import type { SecretManagerServiceClient } from '@google-cloud/secret-manager';
import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { safeCloseClient } from '@common/utils/cleanup.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';

/** Default in-memory TTL for cached Secret Manager payloads (60 seconds). */
const DEFAULT_SECRET_CACHE_TTL_MS = 60_000;

interface CachedSecretEntry {
  value: string;
  expiresAt: number;
}

/**
 * Integrates with Google Cloud Secret Manager to store and manage sensitive infrastructure credentials.
 *
 * Utilizes the official `@google-cloud/secret-manager` client with bounded in-memory TTL caching
 * and singleflight deduplication for concurrent reads to avoid GCP API rate limits and request latency.
 * Assumes the environment has Application Default Credentials (ADC) configured with appropriate IAM roles.
 */
@Injectable()
export class GcpSecretManagerService
  extends BaseService
  implements OnModuleDestroy
{
  private client?: SecretManagerServiceClient;
  private readonly secretCache = new Map<string, CachedSecretEntry>();
  private readonly inFlightSecrets = new Map<string, Promise<string>>();
  private readonly cacheTtlMs: number;
  private cachedProjectId?: string;

  constructor(
    logger: LoggerService,
    @Optional() private readonly configService?: ConfigService,
  ) {
    super(logger);
    const configuredTtl = this.configService?.get<number>(
      'GCP_SECRET_CACHE_TTL_MS',
    );
    this.cacheTtlMs =
      typeof configuredTtl === 'number' &&
      Number.isFinite(configuredTtl) &&
      configuredTtl >= 0
        ? configuredTtl
        : DEFAULT_SECRET_CACHE_TTL_MS;
  }

  async onModuleDestroy() {
    this.clearCache();
    if (this.client) {
      await safeCloseClient(this.client, this.logger, 'Secret Manager');
    }
  }

  /**
   * Lazily requires and instantiates the Secret Manager gRPC client on first use
   * so container cold starts pay zero SDK parse/load cost.
   */
  private getClient(): SecretManagerServiceClient {
    if (!this.client) {
      const secretManagerPkg =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('@google-cloud/secret-manager') as typeof import('@google-cloud/secret-manager');
      this.client = new secretManagerPkg.SecretManagerServiceClient();
    }

    return this.client;
  }

  /**
   * Clears cached secrets (all entries or a specific secret name).
   */
  clearCache(secretName?: string): void {
    if (secretName) {
      this.secretCache.delete(secretName);
      this.inFlightSecrets.delete(secretName);
      return;
    }

    this.secretCache.clear();
    this.inFlightSecrets.clear();
  }

  /**
   * Resolves and caches the active GCP project ID to avoid repeated metadata calls.
   *
   * Prefers `GCP_PROJECT_ID` from ConfigService if available; otherwise queries
   * the client's metadata service and caches the resolved value.
   *
   * @returns The resolved GCP project ID string.
   */
  private async getProjectId(): Promise<string> {
    if (this.cachedProjectId) {
      return this.cachedProjectId;
    }

    const configProjectId = this.configService?.get<string>('GCP_PROJECT_ID');
    if (configProjectId) {
      this.cachedProjectId = configProjectId;
      return this.cachedProjectId;
    }

    const client = this.getClient();
    this.cachedProjectId = await client.getProjectId();
    return this.cachedProjectId;
  }

  /**
   * Adds a new version to an existing GCP secret, effectively updating its plaintext value.
   *
   * Automatically resolves the current GCP project ID. If the secret does not exist,
   * the underlying GCP API will throw an error (it does not create the secret structure automatically).
   *
   * @param secretName - The short secret name (e.g. 'stripe-webhook-secret'), not the full resource path.
   * @param value - The plaintext value to store as the new active version.
   * @throws {Error} When the GCP API rejects the request (e.g., insufficient permissions, secret not found).
   */
  async upsertSecret(secretName: string, value: string): Promise<void> {
    const ctx = { secretName };
    try {
      const projectId = await this.getProjectId();
      const parent = `projects/${projectId}/secrets/${secretName}`;
      const client = this.getClient();

      await client.addSecretVersion({
        parent,
        payload: {
          data: Buffer.from(value, 'utf8'),
        },
      });

      if (this.cacheTtlMs > 0) {
        this.secretCache.set(secretName, {
          value,
          expiresAt: Date.now() + this.cacheTtlMs,
        });
      } else {
        this.secretCache.delete(secretName);
      }

      this.logger.log(
        `Successfully updated secret '${secretName}' in GCP Secret Manager`,
        { ...ctx, step: 'upsert_success' },
      );
    } catch (error) {
      this.logger.error(
        `Failed to update secret '${secretName}' in GCP Secret Manager`,
        { ...ctx, step: 'upsert_failed', err: serializeError(error) },
      );
      throw error;
    }
  }

  /**
   * Retrieves the plaintext payload of the latest version of a secret from GCP Secret Manager.
   *
   * Results are cached in memory for `GCP_SECRET_CACHE_TTL_MS` (default 60s) and concurrent
   * in-flight fetches for the same secret are deduplicated via singleflight promises.
   *
   * @param secretName - The short secret name (e.g. 'stripe-webhook-secret'), not the full resource path.
   * @param options - Optional cache bypass flag for forced live reads.
   * @returns The UTF-8 string value of the secret payload.
   * @throws {Error} When the secret does not exist or payload is missing.
   */
  async getSecret(
    secretName: string,
    options?: { bypassCache?: boolean },
  ): Promise<string> {
    if (!options?.bypassCache && this.cacheTtlMs > 0) {
      const cached = this.secretCache.get(secretName);
      if (cached) {
        if (Date.now() < cached.expiresAt) {
          this.logger.debug(
            `Served secret '${secretName}' from in-memory cache`,
            { secretName, step: 'get_secret_cache_hit' },
          );
          return cached.value;
        }
        this.secretCache.delete(secretName);
      }
    }

    const existingFetch = this.inFlightSecrets.get(secretName);
    if (existingFetch) {
      return existingFetch;
    }

    const fetchPromise = this.fetchSecretVersion(secretName).finally(() => {
      this.inFlightSecrets.delete(secretName);
    });
    this.inFlightSecrets.set(secretName, fetchPromise);

    return fetchPromise;
  }

  private async fetchSecretVersion(secretName: string): Promise<string> {
    const ctx = { secretName };
    try {
      const projectId = await this.getProjectId();
      const name = `projects/${projectId}/secrets/${secretName}/versions/latest`;
      const client = this.getClient();

      const [version] = await client.accessSecretVersion({ name });
      const payload = version.payload?.data?.toString('utf8');

      if (!payload) {
        throw new Error(
          `Secret '${secretName}' payload is empty or not readable`,
        );
      }

      if (this.cacheTtlMs > 0) {
        this.secretCache.set(secretName, {
          value: payload,
          expiresAt: Date.now() + this.cacheTtlMs,
        });
      }

      this.logger.debug(
        `Successfully retrieved secret '${secretName}' from GCP Secret Manager`,
        { ...ctx, step: 'get_secret_success' },
      );
      return payload;
    } catch (error) {
      this.logger.error(
        `Failed to retrieve secret '${secretName}' from GCP Secret Manager`,
        { ...ctx, step: 'get_secret_failed', err: serializeError(error) },
      );
      throw error;
    }
  }
}
