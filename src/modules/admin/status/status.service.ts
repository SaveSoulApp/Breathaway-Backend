import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

import { GcpSecretName } from '@common/enums';
import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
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
  InvalidPlaceholderPayloadException,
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

    const normalizedPlaceholders = this.validateAndNormalizePlaceholders(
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
    );

    try {
      const sendResult = await this.whatsAppAdapter.send({
        to: phoneDigits,
        template: config.template,
        language: config.language,
        params,
        apiKey: credential.value,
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
      const errorMessage = err instanceof Error ? err.message : String(err);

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
    const maskedRecipient = this.maskEmail(dto.email);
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

    const normalizedPlaceholders = this.validateAndNormalizePlaceholders(
      config.placeholders,
      dto.placeholders,
    );

    const { apiKeyOverrides, credentialSource } =
      await this.resolveEmailCredentials(dto.provider, ctx);

    const diagnostics = await this.emailService.sendDirectWithDiagnostics({
      to: dto.email,
      emailType: dto.templateId,
      templateData: normalizedPlaceholders,
      provider: dto.provider as EmailProviderName | undefined,
      apiKeyOverrides,
    });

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
        error: attempt.error,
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
      errorMessage: diagnostics.errorMessage,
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

  /**
   * Validates user-supplied placeholders against the template's registered schema:
   * rejects unknown keys, enforces required fields, verifies primitive types,
   * and applies registered default values when optional fields are omitted.
   */
  private validateAndNormalizePlaceholders(
    definitions: readonly TemplatePlaceholderDefinition[],
    rawPlaceholders?: Record<string, unknown>,
  ): Record<string, unknown> {
    const input = rawPlaceholders ?? {};
    const allowedKeys = new Set(definitions.map((d) => d.key));

    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw new InvalidPlaceholderPayloadException(
          `Unknown placeholder key "${key}". Allowed keys: ${
            allowedKeys.size > 0
              ? Array.from(allowedKeys).join(', ')
              : 'none (static template)'
          }.`,
        );
      }
    }

    const normalized: Record<string, unknown> = {};

    for (const def of definitions) {
      const rawValue = input[def.key];

      if (rawValue === undefined || rawValue === null) {
        if (def.required) {
          throw new InvalidPlaceholderPayloadException(
            `Missing required placeholder "${def.key}".`,
          );
        }
        if (def.defaultValue !== undefined) {
          normalized[def.key] = def.defaultValue;
        }
        continue;
      }

      if (def.type === 'string') {
        if (typeof rawValue !== 'string') {
          throw new InvalidPlaceholderPayloadException(
            `Placeholder "${def.key}" must be a string.`,
          );
        }
        const trimmed = rawValue.trim();
        if (trimmed.length === 0) {
          if (def.required) {
            throw new InvalidPlaceholderPayloadException(
              `Required placeholder "${def.key}" cannot be empty.`,
            );
          }
          if (def.defaultValue !== undefined) {
            normalized[def.key] = def.defaultValue;
          }
          continue;
        }
        if (def.allowedValues && !def.allowedValues.includes(trimmed)) {
          throw new InvalidPlaceholderPayloadException(
            `Placeholder "${def.key}" must be one of: ${def.allowedValues.join(', ')}.`,
          );
        }
        normalized[def.key] = trimmed;
      } else if (def.type === 'number') {
        if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
          throw new InvalidPlaceholderPayloadException(
            `Placeholder "${def.key}" must be a finite number.`,
          );
        }
        normalized[def.key] = rawValue;
      } else if (def.type === 'boolean') {
        if (typeof rawValue !== 'boolean') {
          throw new InvalidPlaceholderPayloadException(
            `Placeholder "${def.key}" must be a boolean.`,
          );
        }
        normalized[def.key] = rawValue;
      }
    }

    return normalized;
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
  ): Promise<{ value?: string; source: CredentialSource }> {
    if (secretName) {
      try {
        const secretValue = await this.gcpSecretManager.getSecret(secretName);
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

  private maskEmail(email: string): string {
    const [name, domain] = email.split('@');
    if (!domain) return '••••';
    const maskedName =
      name.length <= 1
        ? '••••'
        : name.charAt(0) + '••••' + name.charAt(name.length - 1);
    return `${maskedName}@${domain}`;
  }
}
