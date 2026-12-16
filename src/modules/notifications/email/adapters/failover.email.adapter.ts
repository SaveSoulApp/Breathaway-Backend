import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';

import { BrevoEmailAdapter } from './brevo.email.adapter';
import {
  EmailPayload,
  EmailProviderName,
  EmailSendResult,
  IEmailAdapter,
} from './email-adapter.interface';
import { extractEmailErrorMetadata } from './email-error.util';
import { MailgunEmailAdapter } from './mailgun.email.adapter';
import { ResendEmailAdapter } from './resend.email.adapter';
import { SendGridEmailAdapter } from './sendgrid.email.adapter';

export interface EmailProviderAttempt {
  provider: EmailProviderName;
  success: boolean;
  error?: string;
  fromAddress?: string;
  httpStatus?: number;
  messageId?: string;
}

export interface EmailDeliveryDiagnostics {
  success: boolean;
  providerUsed?: EmailProviderName;
  fromAddress?: string;
  httpStatus?: number;
  messageId?: string;
  attempts: EmailProviderAttempt[];
  errorMessage?: string;
}

/**
 * Composite email adapter implementing dynamic priority failover across multiple email providers.
 *
 * Pre-compiles and caches the prioritized provider sequence during service initialization to ensure
 * zero-allocation O(1) pointer access on every outgoing email dispatch.
 * If a provider encounters a transient failure or outage, it emits a structured warning and
 * automatically cascades to the next configured provider in the cached sequence.
 */
@Injectable()
export class FailoverEmailAdapter extends BaseService implements IEmailAdapter {
  private readonly adapterRegistry: Map<string, IEmailAdapter>;
  private readonly orderedAdapters: ReadonlyArray<{
    name: string;
    adapter: IEmailAdapter;
  }>;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    resendAdapter: ResendEmailAdapter,
    brevoAdapter: BrevoEmailAdapter,
    mailgunAdapter: MailgunEmailAdapter,
    sendGridAdapter: SendGridEmailAdapter,
  ) {
    super(loggerService);

    this.adapterRegistry = new Map<string, IEmailAdapter>([
      ['resend', resendAdapter],
      ['brevo', brevoAdapter],
      ['mailgun', mailgunAdapter],
      ['sendgrid', sendGridAdapter],
    ]);

    // Parse and cache once during initialization -> zero string allocations / config lookups on send
    this.orderedAdapters = this.resolveOrderedAdapters();
  }

  /**
   * Returns the cached, pre-resolved priority list of providers.
   */
  getOrderedAdapters(): ReadonlyArray<{
    name: string;
    adapter: IEmailAdapter;
  }> {
    return this.orderedAdapters;
  }

  /**
   * Pre-resolves the configured priority list of providers from the environment.
   * Priority is defined by `EMAIL_PROVIDERS` (comma-separated, e.g. "resend,brevo,mailgun").
   * Defaults to "resend,brevo,mailgun".
   */
  private resolveOrderedAdapters(): Array<{
    name: string;
    adapter: IEmailAdapter;
  }> {
    const configuredChain =
      this.configService.get<string>('EMAIL_PROVIDERS') ??
      'resend,brevo,mailgun';

    const providerNames = Array.from(
      new Set(
        configuredChain
          .split(',')
          .map((p) => p.trim().toLowerCase())
          .filter(Boolean),
      ),
    );

    const resolved: Array<{ name: string; adapter: IEmailAdapter }> = [];

    for (const name of providerNames) {
      const adapter = this.adapterRegistry.get(name);
      if (adapter) {
        resolved.push({ name, adapter });
      } else {
        this.logger.warn(
          `Configured email provider "${name}" is unknown or unsupported`,
          {
            step: 'bootstrap_warning',
            provider: name,
          },
        );
      }
    }

    if (resolved.length === 0) {
      const defaultAdapter = this.adapterRegistry.get('resend')!;
      resolved.push({ name: 'resend', adapter: defaultAdapter });
    }

    return resolved;
  }

  /**
   * Dispatches the email payload across the prioritized list of adapters.
   * Fails over to the next provider upon catching an error.
   *
   * @param payload - Recipient, subject, HTML, and sender metadata.
   * @throws Error if all configured providers fail.
   */
  async send(payload: EmailPayload): Promise<void> {
    const failures: Array<{ provider: string; error: string }> = [];

    for (let i = 0; i < this.orderedAdapters.length; i++) {
      const { name, adapter } = this.orderedAdapters[i];

      try {
        await adapter.send(payload);

        this.logger.log('Email delivered successfully', {
          provider: name,
          step: 'complete',
          attempt: i + 1,
          totalProviders: this.orderedAdapters.length,
          fellBack: i > 0,
        });

        return;
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);

        failures.push({ provider: name, error: errorMessage });

        const nextProvider = this.orderedAdapters[i + 1]?.name;

        if (nextProvider) {
          this.logger.warn(
            'Email delivery failed for provider; attempting fallback to next provider',
            {
              step: 'provider_failover',
              failedProvider: name,
              nextProvider,
              attempt: i + 1,
              err: serializeError(error),
            },
          );
        } else {
          this.logger.error('Final email provider in failover chain failed', {
            step: 'failover_exhausted',
            failedProvider: name,
            attempt: i + 1,
            err: serializeError(error),
          });
        }
      }
    }

    throw new Error(
      `All email providers failed in failover chain: ${failures
        .map((f) => `[${f.provider}] ${f.error}`)
        .join('; ')}`,
    );
  }

  /**
   * Dispatches an email with per-provider diagnostic reporting and optional
   * single-provider targeting or runtime Secret Manager API key overrides.
   *
   * Used by admin verification endpoints; never throws on downstream provider
   * errors so callers receive full attempt telemetry.
   */
  async sendWithDiagnostics(
    payload: EmailPayload,
    options?: {
      provider?: EmailProviderName;
      apiKeyOverrides?: Partial<Record<EmailProviderName, string>>;
      timeoutMs?: number;
    },
  ): Promise<EmailDeliveryDiagnostics> {
    const targets: ReadonlyArray<{ name: string; adapter: IEmailAdapter }> =
      options?.provider
        ? (() => {
            const selected = this.adapterRegistry.get(options.provider);
            return selected
              ? [{ name: options.provider, adapter: selected }]
              : [];
          })()
        : this.orderedAdapters;

    if (targets.length === 0) {
      return {
        success: false,
        attempts: [],
        errorMessage: `Unsupported email provider: ${options?.provider ?? 'none'}`,
      };
    }

    const attempts: EmailProviderAttempt[] = [];

    for (const { name, adapter } of targets) {
      const providerName = name as EmailProviderName;
      const apiKeyOverride = options?.apiKeyOverrides?.[providerName];
      const attemptPayload: EmailPayload = {
        ...payload,
        ...(apiKeyOverride ? { apiKeyOverride } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      };

      try {
        const result: EmailSendResult | void = await this.executeWithTimeout(
          adapter.send(attemptPayload),
          providerName,
          options?.timeoutMs,
        );
        const attempt: EmailProviderAttempt = {
          provider: providerName,
          success: true,
          ...(result?.fromAddress !== undefined
            ? { fromAddress: result.fromAddress }
            : {}),
          ...(result?.httpStatus !== undefined
            ? { httpStatus: result.httpStatus }
            : {}),
          ...(result?.messageId !== undefined
            ? { messageId: result.messageId }
            : {}),
        };
        attempts.push(attempt);
        return {
          success: true,
          providerUsed: providerName,
          ...(attempt.fromAddress !== undefined
            ? { fromAddress: attempt.fromAddress }
            : {}),
          ...(attempt.httpStatus !== undefined
            ? { httpStatus: attempt.httpStatus }
            : {}),
          ...(attempt.messageId !== undefined
            ? { messageId: attempt.messageId }
            : {}),
          attempts,
        };
      } catch (error) {
        const metadata = extractEmailErrorMetadata(error);
        attempts.push({
          provider: providerName,
          success: false,
          error: metadata.message,
          ...(metadata.fromAddress !== undefined
            ? { fromAddress: metadata.fromAddress }
            : {}),
          ...(metadata.httpStatus !== undefined
            ? { httpStatus: metadata.httpStatus }
            : {}),
        });
      }
    }

    const lastAttempt = attempts[attempts.length - 1];
    return {
      success: false,
      ...(lastAttempt?.fromAddress !== undefined
        ? { fromAddress: lastAttempt.fromAddress }
        : {}),
      ...(lastAttempt?.httpStatus !== undefined
        ? { httpStatus: lastAttempt.httpStatus }
        : {}),
      attempts,
      errorMessage: attempts
        .map((a) => `[${a.provider}] ${a.error ?? 'Unknown error'}`)
        .join('; '),
    };
  }

  private async executeWithTimeout<T>(
    promise: Promise<T>,
    provider: EmailProviderName,
    timeoutMs?: number,
  ): Promise<T> {
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return promise;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `Email delivery timed out after ${timeoutMs}ms for provider ${provider}`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
