import {
  Injectable,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { isProductionEnvironment } from '@common/utils/env.utils';
import { ContextualLogger, LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';

export interface PendingEnrollmentRecord {
  encryptedSecret: string;
  expiresAtMs: number;
  failedAttempts: number;
}

export interface StepUpSessionPayload {
  adminSub: string;
  email: string;
  enrolledAtIso: string | null;
  expiresAtMs: number;
}

export const PENDING_ENROLLMENT_TTL_SECONDS = 600;
export const STEPUP_SESSION_TTL_SECONDS = 900;

const MAX_FALLBACK_ENTRIES = 1000;

/**
 * Ephemeral state store for admin TOTP pending enrollments and short-lived step-up sessions.
 *
 * Uses Redis in production and fails closed if Redis is unconfigured in production
 * so state is never split across stateless Cloud Run instances.
 */
@Injectable()
export class AdminStepUpStoreService {
  private readonly logger: ContextualLogger;
  private readonly fallbackPendingEnrollments = new Map<
    string,
    PendingEnrollmentRecord
  >();
  private readonly fallbackStepUpSessions = new Map<
    string,
    StepUpSessionPayload
  >();

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    @Optional() private readonly redisService?: RedisService,
  ) {
    this.logger = loggerService.forContext(AdminStepUpStoreService.name);
  }

  async savePendingEnrollment(
    adminSub: string,
    record: PendingEnrollmentRecord,
  ): Promise<void> {
    if (this.redisService?.isConfigured) {
      const remainingSeconds = Math.max(
        1,
        Math.ceil((record.expiresAtMs - Date.now()) / 1000),
      );
      await this.redisService.set(
        this.buildPendingEnrollmentKey(adminSub),
        JSON.stringify(record),
        { ttlSeconds: remainingSeconds },
      );
      return;
    }

    this.assertNonProductionFallback('savePendingEnrollment');
    this.pruneExpired(this.fallbackPendingEnrollments);
    this.fallbackPendingEnrollments.set(adminSub, record);
  }

  async getPendingEnrollment(
    adminSub: string,
  ): Promise<PendingEnrollmentRecord | null> {
    if (this.redisService?.isConfigured) {
      const key = this.buildPendingEnrollmentKey(adminSub);
      const raw = await this.redisService.get(key);
      if (!raw) return null;

      const parsed = this.safeJsonParse<PendingEnrollmentRecord>(raw, key);
      if (!parsed || parsed.expiresAtMs <= Date.now()) {
        await this.redisService.del(key);
        return null;
      }
      return parsed;
    }

    this.assertNonProductionFallback('getPendingEnrollment');
    const local = this.fallbackPendingEnrollments.get(adminSub) ?? null;
    if (local && local.expiresAtMs <= Date.now()) {
      this.fallbackPendingEnrollments.delete(adminSub);
      return null;
    }
    return local;
  }

  async deletePendingEnrollment(adminSub: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.del(this.buildPendingEnrollmentKey(adminSub));
      return;
    }
    this.fallbackPendingEnrollments.delete(adminSub);
  }

  async saveStepUpSession(
    tokenHash: string,
    payload: StepUpSessionPayload,
  ): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.set(
        this.buildStepUpKey(tokenHash),
        JSON.stringify(payload),
        { ttlSeconds: STEPUP_SESSION_TTL_SECONDS },
      );
      return;
    }

    this.assertNonProductionFallback('saveStepUpSession');
    this.pruneExpired(this.fallbackStepUpSessions);
    this.fallbackStepUpSessions.set(tokenHash, payload);
  }

  async getStepUpSession(
    tokenHash: string,
  ): Promise<StepUpSessionPayload | null> {
    if (this.redisService?.isConfigured) {
      const key = this.buildStepUpKey(tokenHash);
      const raw = await this.redisService.get(key);
      if (!raw) return null;

      const parsed = this.safeJsonParse<StepUpSessionPayload>(raw, key);
      if (!parsed || parsed.expiresAtMs <= Date.now()) {
        await this.redisService.del(key);
        return null;
      }
      return parsed;
    }

    this.assertNonProductionFallback('getStepUpSession');
    const local = this.fallbackStepUpSessions.get(tokenHash) ?? null;
    if (local && local.expiresAtMs <= Date.now()) {
      this.fallbackStepUpSessions.delete(tokenHash);
      return null;
    }
    return local;
  }

  async deleteStepUpSession(tokenHash: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.del(this.buildStepUpKey(tokenHash));
      return;
    }
    this.fallbackStepUpSessions.delete(tokenHash);
  }

  private assertNonProductionFallback(operation: string): void {
    if (isProductionEnvironment(this.configService)) {
      this.logger.error(
        'Redis is required for admin step-up security in production',
        { step: operation },
      );
      throw new InternalServerErrorException(
        'Redis is required for admin step-up security in production',
      );
    }
  }

  private safeJsonParse<T>(raw: string, key: string): T | null {
    try {
      return JSON.parse(raw) as T;
    } catch {
      this.logger.warn('Discarding corrupted Redis JSON payload', {
        step: 'parse_redis_payload',
        key,
      });
      return null;
    }
  }

  private pruneExpired<T extends { expiresAtMs: number }>(
    store: Map<string, T>,
  ): void {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAtMs <= now) {
        store.delete(key);
      }
    }
    while (store.size >= MAX_FALLBACK_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (!oldestKey) break;
      store.delete(oldestKey);
    }
  }

  private buildPendingEnrollmentKey(adminSub: string): string {
    return `admin:totp:pending:${adminSub}`;
  }

  private buildStepUpKey(tokenHash: string): string {
    return `admin:stepup:${tokenHash}`;
  }
}
