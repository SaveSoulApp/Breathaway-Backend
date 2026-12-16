import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

import { GcpSecretName } from '@common/enums';
import { DateUtil } from '@common/utils/date.utils';
import { maskEmail } from '@common/utils/email.utils';
import { scrubPii, serializeError } from '@common/utils/error.utils';
import { maskPhoneNumber } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { GcpSecretManagerService } from '@core/gcp-secret-manager/gcp-secret-manager.service';
import { LoggerService } from '@core/logger';
import { EmailProviderName } from '@modules/notifications/email/adapters/email-adapter.interface';
import { EMAIL_TEMPLATE_MAP } from '@modules/notifications/email/email-template.registry';
import { EmailService } from '@modules/notifications/email/email.service';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';
import type { TemplatePlaceholderDefinition } from '@modules/notifications/interfaces/template-placeholder.interface';
import {
  type IWhatsAppAdapter,
  WHATSAPP_ADAPTER_TOKEN,
} from '@modules/notifications/whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppSendError } from '@modules/notifications/whatsapp/whatsapp-delivery.errors';
import {
  WHATSAPP_TEMPLATE_MAP,
  WhatsAppTemplateConfig,
} from '@modules/notifications/whatsapp/whatsapp-template.registry';

import {
  InvalidVerificationPhoneException,
  UnsupportedEmailTemplateException,
  UnsupportedWhatsAppTemplateException,
} from './application/exceptions';
import {
  EmailTemplateMetadataResponseDto,
  TemplatePlaceholderResponseDto,
  VerifyEmailStatusRequestDto,
  VerifyEmailStatusResponseDto,
  VerifyWhatsAppStatusRequestDto,
  VerifyWhatsAppStatusResponseDto,
  WhatsAppTemplateMetadataResponseDto,
} from './dto';
import { CredentialSource, EmailVerificationProvider } from './enums';
import { validateAndNormalizePlaceholders } from './utils/template-placeholder.validator';

const DEFAULT_FAILOVER_VERIFY_TIMEOUT_MS = 3000;
const DEFAULT_TARGETED_VERIFY_TIMEOUT_MS = 5000;
const MAX_DIAGNOSTIC_ERROR_LENGTH = 500;
const BASIC_AUTH_REGEX = /\bBasic\s+[A-Za-z0-9+/=]{6,}/gi;
const INLINE_API_KEY_REGEX =
  /((?:x-api-key|api[-_]?key|authorization)\s*[:=]\s*['"]?)[A-Za-z0-9._+/=-]{6,}['"]?/gi;
const PROVIDER_KEY_TOKEN_REGEX =
  /\b(?:re|SG|xkeysib)-[A-Za-z0-9._-]{8,}|\bkey-[a-f0-9]{16,}/gi;

interface EmailProviderSecretMapping {
  secretName?: GcpSecretName;
  envKey: string;
}

const EMAIL_PROVIDER_SECRET_MAP: Record<
  EmailVerificationProvider,
  EmailProviderSecretMapping
> = {
  [EmailVerificationProvider.RESEND]: {
    secretName: GcpSecretName.RESEND_API_KEY,
    envKey: 'RESEND_API_KEY',
  },
  [EmailVerificationProvider.BREVO]: {
    secretName: GcpSecretName.BREVO_API_KEY,
    envKey: 'BREVO_API_KEY',
  },
  [EmailVerificationProvider.MAILGUN]: {
    envKey: 'MAILGUN_API_KEY',
  },
  [EmailVerificationProvider.SENDGRID]: {
    envKey: 'SENDGRID_API_KEY',
  },
};

/**
 * Provides administrative template discovery and live end-to-end delivery
 * verification for WhatsApp and Email channels using live GCP Secret Manager
 * credentials (with automatic ConfigService fallback for local environments).
 */
@Injectable()
export class StatusService extends BaseService {
  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    private readonly gcpSecretManager: GcpSecretManagerService,
    private readonly emailService: EmailService,
    @Inject(WHATSAPP_ADAPTER_TOKEN)
    private readonly whatsAppAdapter: IWhatsAppAdapter,
  ) {
    super(loggerService);
  }

  /**
   * Lists all registered WhatsApp templates and their expected placeholder schemas.
   */
  listWhatsAppTemplates(): WhatsAppTemplateMetadataResponseDto[] {
    const entries = Object.entries(WHATSAPP_TEMPLATE_MAP) as Array<
      [NotificationType, WhatsAppTemplateConfig]
    >;

    return entries.map(([templateId, config]) =>
      this.mapWhatsAppTemplate(templateId, config),
    );
  }

  /**
   * Retrieves placeholder metadata for a single registered WhatsApp template.
   *
   * @throws {UnsupportedWhatsAppTemplateException} When the templateId is not registered.
   */
  getWhatsAppTemplate(
    templateId: NotificationType,
  ): WhatsAppTemplateMetadataResponseDto {
    const config = WHATSAPP_TEMPLATE_MAP[templateId];
    if (!config) {
      this.logger.warn('Requested unsupported WhatsApp template metadata', {
        templateId,
        step: 'template_lookup',
      });
      throw new UnsupportedWhatsAppTemplateException(String(templateId));
    }

    return this.mapWhatsAppTemplate(templateId, config);
  }

  /**
   * Lists all registered Email templates and their expected placeholder schemas.
   */
  listEmailTemplates(): EmailTemplateMetadataResponseDto[] {
    return (Object.keys(EMAIL_TEMPLATE_MAP) as EmailType[]).map((templateId) =>
      this.mapEmailTemplate(templateId),
    );
  }

  /**
   * Retrieves placeholder metadata for a single registered Email template.
   *
   * @throws {UnsupportedEmailTemplateException} When the templateId is not registered.
   */
  getEmailTemplate(templateId: EmailType): EmailTemplateMetadataResponseDto {
    if (!EMAIL_TEMPLATE_MAP[templateId]) {
      this.logger.warn('Requested unsupported Email template metadata', {
        templateId,
        step: 'template_lookup',
      });
      throw new UnsupportedEmailTemplateException(String(templateId));
    }

    return this.mapEmailTemplate(templateId);
  }

  /**
   * Validates inputs, resolves live WhatsApp credentials from GCP Secret Manager,
   * and dispatches a live WhatsApp verification message via the active adapter.
   */
  async verifyWhatsApp(
    dto: VerifyWhatsAppStatusRequestDto,
  ): Promise<VerifyWhatsAppStatusResponseDto> {
    const ctx = {
      templateId: dto.templateId,
    };
    this.logger.log('WhatsApp status verification started', {
      ...ctx,
      step: 'init',
    });

    const config = WHATSAPP_TEMPLATE_MAP[dto.templateId];
    if (!config) {
      throw new UnsupportedWhatsAppTemplateException(String(dto.templateId));
    }

    const phoneDigits = this.normalizePhoneForWhatsApp(dto.phoneNumber);
    const maskedRecipient = maskPhoneNumber(phoneDigits);

    const normalizedPlaceholders = validateAndNormalizePlaceholders(
      config.placeholders,
      dto.placeholders,
    );

    const params = config.buildPayload
      ? config.buildPayload(normalizedPlaceholders)
      : undefined;

    const credential = await this.resolveSecretWithFallback(
      GcpSecretName.LITEAPP_WHATSAPP_KEY,
      'LITEAPP_WHATSAPP_KEY',
      { ...ctx, recipient: maskedRecipient },
      dto.refreshCredentials === true,
    );

    try {
      const sendResult = await this.whatsAppAdapter.send({
        to: phoneDigits,
        template: config.template,
        language: config.language,
        params,
        apiKey: credential.value,
        skipRateLimitRetries: true,
      });

      this.logger.log('WhatsApp status verification succeeded', {
        ...ctx,
        recipient: maskedRecipient,
        templateName: config.template,
        credentialSource: credential.source,
        messageId: sendResult.messageId,
        step: 'complete',
      });

      return {
        success: true,
        templateId: dto.templateId,
        templateName: config.template,
        language: config.language,
        recipient: maskedRecipient,
        credentialSource: credential.source,
        messageId: sendResult.messageId,
        providerStatus: sendResult.status,
        final: sendResult.final,
        checkedAt: DateUtil.now().toISOString(),
      };
    } catch (err) {
      const errorCode =
        err instanceof WhatsAppSendError
          ? (err.errorCode ??
            (err.httpStatus !== undefined ? String(err.httpStatus) : undefined))
          : 'WHATSAPP_SEND_ERROR';
      const rawErrorMessage = err instanceof Error ? err.message : String(err);
      const errorMessage = this.sanitizeDiagnosticErrorMessage(
        rawErrorMessage,
        [credential.value],
      );

      this.logger.error('WhatsApp status verification failed', {
        ...ctx,
        recipient: maskedRecipient,
        templateName: config.template,
        credentialSource: credential.source,
        errorCode,
        step: 'dispatch_failed',
        err: serializeError(err),
      });

      return {
        success: false,
        templateId: dto.templateId,
        templateName: config.template,
        language: config.language,
        recipient: maskedRecipient,
        credentialSource: credential.source,
        errorCode,
        errorMessage,
        checkedAt: DateUtil.now().toISOString(),
      };
    }
  }

  /**
   * Validates inputs, resolves live Email provider credentials from GCP Secret Manager /
   * ConfigService, renders the Handlebars template, and dispatches a live verification email.
   */
  async verifyEmail(
    dto: VerifyEmailStatusRequestDto,
  ): Promise<VerifyEmailStatusResponseDto> {
    const maskedRecipient = maskEmail(dto.email);
    const ctx = {
      templateId: dto.templateId,
      recipient: maskedRecipient,
      provider: dto.provider ?? 'failover',
    };

    this.logger.log('Email status verification started', {
      ...ctx,
      step: 'init',
    });

    const config = EMAIL_TEMPLATE_MAP[dto.templateId];
    if (!config) {
      throw new UnsupportedEmailTemplateException(String(dto.templateId));
    }

    const normalizedPlaceholders = validateAndNormalizePlaceholders(
      config.placeholders,
      dto.placeholders,
    );

    const { apiKeyOverrides, credentialSource } =
      await this.resolveEmailCredentials(
        dto.provider,
        ctx,
        dto.refreshCredentials === true,
      );
    const timeoutMs =
      dto.timeoutMs ?? this.resolveVerificationEmailTimeoutMs(dto.provider);

    const diagnostics = await this.emailService.sendDirectWithDiagnostics({
      to: dto.email,
      emailType: dto.templateId,
      templateData: normalizedPlaceholders,
      provider: dto.provider as EmailProviderName | undefined,
      apiKeyOverrides,
      timeoutMs,
    });

    const resolvedSecrets = Object.values(apiKeyOverrides);

    this.logger.log('Email status verification completed', {
      ...ctx,
      success: diagnostics.success,
      credentialSource,
      providerUsed: diagnostics.providerUsed,
      attemptCount: diagnostics.attempts.length,
      step: 'complete',
    });

    return {
      success: diagnostics.success,
      templateId: dto.templateId,
      recipient: maskedRecipient,
      credentialSource,
      providerUsed: diagnostics.providerUsed as
        | EmailVerificationProvider
        | undefined,
      ...(diagnostics.fromAddress !== undefined
        ? { fromAddress: diagnostics.fromAddress }
        : {}),
      ...(diagnostics.httpStatus !== undefined
        ? { httpStatus: diagnostics.httpStatus }
        : {}),
      ...(diagnostics.messageId !== undefined
        ? { messageId: diagnostics.messageId }
        : {}),
      attempts: diagnostics.attempts.map((attempt) => ({
        provider: attempt.provider as EmailVerificationProvider,
        success: attempt.success,
        error: this.sanitizeDiagnosticErrorMessage(
          attempt.error,
          resolvedSecrets,
        ),
        ...(attempt.fromAddress !== undefined
          ? { fromAddress: attempt.fromAddress }
          : {}),
        ...(attempt.httpStatus !== undefined
          ? { httpStatus: attempt.httpStatus }
          : {}),
        ...(attempt.messageId !== undefined
          ? { messageId: attempt.messageId }
          : {}),
      })),
      errorMessage: this.sanitizeDiagnosticErrorMessage(
        diagnostics.errorMessage,
        resolvedSecrets,
      ),
      checkedAt: DateUtil.now().toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private mapWhatsAppTemplate(
    templateId: NotificationType,
    config: WhatsAppTemplateConfig,
  ): WhatsAppTemplateMetadataResponseDto {
    return {
      templateId,
      templateName: config.template,
      language: config.language,
      description: config.description,
      placeholders: this.mapPlaceholders(config.placeholders),
    };
  }

  private mapEmailTemplate(
    templateId: EmailType,
  ): EmailTemplateMetadataResponseDto {
    const config = EMAIL_TEMPLATE_MAP[templateId];
    return {
      templateId,
      templateFile: config.templateFile,
      subjectTemplate: config.subject,
      description: config.description,
      placeholders: this.mapPlaceholders(config.placeholders),
    };
  }

  private mapPlaceholders(
    definitions: readonly TemplatePlaceholderDefinition[],
  ): TemplatePlaceholderResponseDto[] {
    return definitions.map((def) => ({
      key: def.key,
      label: def.label,
      type: def.type,
      required: def.required,
      description: def.description,
      example: def.example,
      defaultValue: def.defaultValue,
      allowedValues: def.allowedValues ? [...def.allowedValues] : undefined,
    }));
  }

  private resolveVerificationEmailTimeoutMs(
    provider?: EmailVerificationProvider,
  ): number {
    const configured = this.configService.get<number>(
      'STATUS_EMAIL_VERIFY_TIMEOUT_MS',
    );
    if (
      typeof configured === 'number' &&
      Number.isFinite(configured) &&
      configured >= 500
    ) {
      return configured;
    }

    return provider
      ? DEFAULT_TARGETED_VERIFY_TIMEOUT_MS
      : DEFAULT_FAILOVER_VERIFY_TIMEOUT_MS;
  }

  /**
   * Sanitizes upstream diagnostic error messages before serializing them to admin
   * responses so resolved API keys, auth headers, PII, or verbose payloads never leak.
   */
  private sanitizeDiagnosticErrorMessage(
    rawMessage: string | undefined,
    secrets: Array<string | undefined>,
    maxLength = MAX_DIAGNOSTIC_ERROR_LENGTH,
  ): string | undefined {
    if (!rawMessage) {
      return undefined;
    }

    let sanitized = rawMessage;
    for (const secret of secrets) {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4 && sanitized.includes(trimmed)) {
        sanitized = sanitized.split(trimmed).join('[REDACTED]');
      }
    }

    sanitized = sanitized
      .replace(BASIC_AUTH_REGEX, 'Basic [REDACTED]')
      .replace(INLINE_API_KEY_REGEX, '$1[REDACTED]')
      .replace(PROVIDER_KEY_TOKEN_REGEX, '[REDACTED]');

    sanitized = scrubPii(sanitized);

    if (sanitized.length > maxLength) {
      return `${sanitized.slice(0, maxLength)}... [TRUNCATED]`;
    }

    return sanitized;
  }

  /**
   * Parses and validates an international phone number via libphonenumber-js,
   * returning ITU-T E.164 digits-only format without '+' as required by LiteApp.
   */
  private normalizePhoneForWhatsApp(rawPhone: string): string {
    const trimmed = rawPhone.trim();
    if (!trimmed) {
      throw new InvalidVerificationPhoneException();
    }

    try {
      const candidate = trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
      const parsed = parsePhoneNumberWithError(candidate);
      if (parsed.isValid()) {
        return `${parsed.countryCallingCode}${parsed.nationalNumber}`;
      }
    } catch {
      // Handled by unified InvalidVerificationPhoneException below
    }

    throw new InvalidVerificationPhoneException();
  }

  /**
   * Resolves credentials for the requested email provider (or all configured
   * failover providers) from GCP Secret Manager with ConfigService fallback.
   */
  private async resolveEmailCredentials(
    provider: EmailVerificationProvider | undefined,
    ctx: Record<string, unknown>,
    bypassCache = false,
  ): Promise<{
    apiKeyOverrides: Partial<Record<EmailProviderName, string>>;
    credentialSource: CredentialSource;
  }> {
    const targetProviders = provider
      ? [provider]
      : this.resolveConfiguredEmailProviders();

    const apiKeyOverrides: Partial<Record<EmailProviderName, string>> = {};
    let usedSecretManager = false;
    let usedEnvConfig = false;

    await Promise.all(
      targetProviders.map(async (target) => {
        const mapping = EMAIL_PROVIDER_SECRET_MAP[target];
        const resolved = await this.resolveSecretWithFallback(
          mapping.secretName,
          mapping.envKey,
          { ...ctx, targetProvider: target },
          bypassCache,
        );
        if (resolved.value) {
          apiKeyOverrides[target as EmailProviderName] = resolved.value;
          if (resolved.source === CredentialSource.GCP_SECRET_MANAGER) {
            usedSecretManager = true;
          } else if (resolved.source === CredentialSource.ENV_CONFIG) {
            usedEnvConfig = true;
          }
        }
      }),
    );

    const credentialSource = usedSecretManager
      ? CredentialSource.GCP_SECRET_MANAGER
      : usedEnvConfig
        ? CredentialSource.ENV_CONFIG
        : CredentialSource.NONE;

    return { apiKeyOverrides, credentialSource };
  }

  private resolveConfiguredEmailProviders(): EmailVerificationProvider[] {
    const rawChain =
      this.configService.get<string>('EMAIL_PROVIDERS') ??
      'resend,brevo,mailgun';
    const validProviders = new Set<string>(
      Object.values(EmailVerificationProvider),
    );
    const parsed = Array.from(
      new Set(
        rawChain
          .split(',')
          .map((p) => p.trim().toLowerCase())
          .filter((p): p is EmailVerificationProvider => validProviders.has(p)),
      ),
    );

    return parsed.length > 0 ? parsed : [EmailVerificationProvider.RESEND];
  }

  private async resolveSecretWithFallback(
    secretName: GcpSecretName | undefined,
    envKey: string,
    ctx: Record<string, unknown>,
    bypassCache = false,
  ): Promise<{ value?: string; source: CredentialSource }> {
    if (secretName) {
      try {
        const secretValue = bypassCache
          ? await this.gcpSecretManager.getSecret(secretName, {
              bypassCache: true,
            })
          : await this.gcpSecretManager.getSecret(secretName);
        const trimmed = secretValue?.trim();
        if (trimmed) {
          return {
            value: trimmed,
            source: CredentialSource.GCP_SECRET_MANAGER,
          };
        }
      } catch (err) {
        this.logger.warn(
          'Could not fetch secret from Secret Manager, falling back to ConfigService',
          {
            ...ctx,
            secretName,
            envKey,
            step: 'fallback_config',
            err: serializeError(err),
          },
        );
      }
    }

    const envValue = this.configService.get<string>(envKey)?.trim();
    if (envValue) {
      return {
        value: envValue,
        source: CredentialSource.ENV_CONFIG,
      };
    }

    return { source: CredentialSource.NONE };
  }
}
