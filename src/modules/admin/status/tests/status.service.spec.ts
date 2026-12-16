import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { GcpSecretName } from '@common/enums';
import { DateUtil } from '@common/utils/date.utils';
import { GcpSecretManagerService } from '@core/gcp-secret-manager/gcp-secret-manager.service';
import { LoggerService } from '@core/logger';
import { EmailService } from '@modules/notifications/email/email.service';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';
import {
  type IWhatsAppAdapter,
  WHATSAPP_ADAPTER_TOKEN,
} from '@modules/notifications/whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppSendError } from '@modules/notifications/whatsapp/whatsapp-delivery.errors';

import {
  InvalidPlaceholderPayloadException,
  InvalidVerificationPhoneException,
  UnsupportedEmailTemplateException,
  UnsupportedWhatsAppTemplateException,
} from '../application/exceptions';
import { CredentialSource, EmailVerificationProvider } from '../enums';
import { StatusService } from '../status.service';

describe('StatusService', () => {
  let service: StatusService;
  let mockConfigService: { get: jest.Mock };
  let mockSecretManager: { getSecret: jest.Mock };
  let mockEmailService: { sendDirectWithDiagnostics: jest.Mock };
  let mockWhatsAppAdapter: jest.Mocked<IWhatsAppAdapter>;
  let contextualLogger: Record<string, jest.Mock>;

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      event: jest.fn(),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    } as unknown as jest.Mocked<LoggerService>;

    mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'EMAIL_PROVIDERS') return 'resend,brevo,mailgun';
        return undefined;
      }),
    };

    mockSecretManager = {
      getSecret: jest.fn(),
    };

    mockEmailService = {
      sendDirectWithDiagnostics: jest.fn(),
    };

    mockWhatsAppAdapter = {
      send: jest.fn(),
      getStatus: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StatusService,
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: GcpSecretManagerService, useValue: mockSecretManager },
        { provide: EmailService, useValue: mockEmailService },
        { provide: WHATSAPP_ADAPTER_TOKEN, useValue: mockWhatsAppAdapter },
      ],
    }).compile();

    service = module.get<StatusService>(StatusService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('template metadata discovery', () => {
    it('lists all registered WhatsApp templates with placeholder definitions', () => {
      // Arrange & Act
      const templates = service.listWhatsAppTemplates();

      // Assert
      expect(templates.length).toBe(5);
      const hintTemplate = templates.find(
        (t) => t.templateId === NotificationType.LIKE_RECEIVED_WITH_HINT,
      );
      expect(hintTemplate).toBeDefined();
      expect(hintTemplate?.templateName).toBe(
        'breathaway_someone_liked_you_hint_v1',
      );
      expect(hintTemplate?.placeholders.map((p) => p.key)).toEqual([
        'name',
        'maskedHint',
        'hintIdentityType',
        'buttonUrlVariable',
      ]);
    });

    it('returns metadata for a specific WhatsApp templateId', () => {
      // Arrange & Act
      const template = service.getWhatsAppTemplate(NotificationType.NEW_MATCH);

      // Assert
      expect(template.templateId).toBe(NotificationType.NEW_MATCH);
      expect(template.templateName).toBe('breathaway_new_match_v2');
      expect(template.placeholders).toHaveLength(1);
      expect(template.placeholders[0].key).toBe('buttonUrlVariable');
    });

    it('throws UnsupportedWhatsAppTemplateException for an unregistered WhatsApp templateId', () => {
      // Arrange & Act & Assert
      expect(() =>
        service.getWhatsAppTemplate(NotificationType.PAYMENT_COMPLETED),
      ).toThrow(UnsupportedWhatsAppTemplateException);
    });

    it('lists all registered Email templates with placeholder definitions', () => {
      // Arrange & Act
      const templates = service.listEmailTemplates();

      // Assert
      expect(templates.length).toBe(Object.values(EmailType).length);
      const otpTemplate = templates.find(
        (t) => t.templateId === EmailType.EMAIL_VERIFICATION_OTP,
      );
      expect(otpTemplate?.templateFile).toBe('email-verification-otp');
      expect(otpTemplate?.placeholders.map((p) => p.key)).toEqual([
        'name',
        'otp',
        'expiresInMinutes',
      ]);
    });

    it('throws UnsupportedEmailTemplateException for an unknown Email templateId', () => {
      // Arrange & Act & Assert
      expect(() =>
        service.getEmailTemplate('UNKNOWN_EMAIL_TEMPLATE' as EmailType),
      ).toThrow(UnsupportedEmailTemplateException);
    });
  });

  describe('verifyWhatsApp', () => {
    it('resolves live Secret Manager credentials, normalizes phone, and returns success diagnostics', async () => {
      // Arrange
      const fixedNow = DateUtil.parse('2026-12-14T18:00:00.000Z');
      jest.spyOn(DateUtil, 'now').mockReturnValue(fixedNow);
      mockSecretManager.getSecret.mockResolvedValue('live-liteapp-secret');
      mockWhatsAppAdapter.send.mockResolvedValue({
        messageId: 'wamid.12345',
        status: 'accepted',
        final: false,
      });

      // Act
      const result = await service.verifyWhatsApp({
        phoneNumber: '+91 98765 43210',
        templateId: NotificationType.LIKE_RECEIVED_WITH_HINT,
        placeholders: {
          name: 'Priya',
          maskedHint: '+91 •8•••4••1•',
          hintIdentityType: 'PHONE',
        },
      });

      // Assert
      expect(mockSecretManager.getSecret).toHaveBeenCalledWith(
        GcpSecretName.LITEAPP_WHATSAPP_KEY,
      );
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith({
        to: '919876543210',
        template: 'breathaway_someone_liked_you_hint_v1',
        language: 'en',
        params: {
          variables: [
            'Priya',
            'They chose to show you part of their number as a clue: +91 •8•••4••1•',
          ],
        },
        apiKey: 'live-liteapp-secret',
        skipRateLimitRetries: true,
      });
      expect(result).toEqual({
        success: true,
        templateId: NotificationType.LIKE_RECEIVED_WITH_HINT,
        templateName: 'breathaway_someone_liked_you_hint_v1',
        language: 'en',
        recipient: '91****3210',
        credentialSource: CredentialSource.GCP_SECRET_MANAGER,
        messageId: 'wamid.12345',
        providerStatus: 'accepted',
        final: false,
        checkedAt: '2026-12-14T18:00:00.000Z',
      });
    });

    it('falls back to ConfigService when Secret Manager is unavailable', async () => {
      // Arrange
      mockSecretManager.getSecret.mockRejectedValue(
        new Error('ADC not configured'),
      );
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'LITEAPP_WHATSAPP_KEY') return 'local-env-key';
        return undefined;
      });
      mockWhatsAppAdapter.send.mockResolvedValue({
        messageId: 'wamid.local',
        status: 'accepted',
        final: false,
      });

      // Act
      const result = await service.verifyWhatsApp({
        phoneNumber: '+919876543210',
        templateId: NotificationType.WELCOME,
      });

      // Assert
      expect(result.credentialSource).toBe(CredentialSource.ENV_CONFIG);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '919876543210',
          template: 'breathaway_new_user_login',
          params: undefined,
          apiKey: 'local-env-key',
        }),
      );
    });

    it('returns structured failure result when WhatsApp adapter rejects with WhatsAppSendError', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('bad-secret');
      mockWhatsAppAdapter.send.mockRejectedValue(
        new WhatsAppSendError(
          'LiteApp WhatsApp delivery failed: Unauthorized',
          {
            retryKind: 'PERMANENT',
            httpStatus: 401,
            errorCode: '401',
            errorMessage: 'Unauthorized',
          },
        ),
      );

      // Act
      const result = await service.verifyWhatsApp({
        phoneNumber: '+919876543210',
        templateId: NotificationType.NEW_MATCH,
      });

      // Assert
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('401');
      expect(result.errorMessage).toContain('Unauthorized');
      expect(result.credentialSource).toBe(CredentialSource.GCP_SECRET_MANAGER);
    });

    it('throws InvalidVerificationPhoneException for malformed phone numbers', async () => {
      // Arrange & Act & Assert
      await expect(
        service.verifyWhatsApp({
          phoneNumber: 'not-a-phone',
          templateId: NotificationType.WELCOME,
        }),
      ).rejects.toThrow(InvalidVerificationPhoneException);
    });

    it('throws InvalidPlaceholderPayloadException when required WhatsApp placeholder is missing', async () => {
      // Arrange & Act & Assert
      await expect(
        service.verifyWhatsApp({
          phoneNumber: '+919876543210',
          templateId: NotificationType.LIKE_RECEIVED_WITH_HINT,
          placeholders: { name: 'Priya' },
        }),
      ).rejects.toThrow(InvalidPlaceholderPayloadException);
    });

    it('throws InvalidPlaceholderPayloadException when unknown placeholder key is supplied', async () => {
      // Arrange & Act & Assert
      await expect(
        service.verifyWhatsApp({
          phoneNumber: '+919876543210',
          templateId: NotificationType.WELCOME,
          placeholders: { unexpectedKey: 'value' },
        }),
      ).rejects.toThrow(InvalidPlaceholderPayloadException);
    });

    it('redacts WhatsApp credential tokens and truncates verbose error messages', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('liteapp_secret_xyz');
      mockWhatsAppAdapter.send.mockRejectedValue(
        new Error(
          'Request failed with Bearer liteapp_secret_xyz and ' +
            'Z'.repeat(600),
        ),
      );

      // Act
      const result = await service.verifyWhatsApp({
        phoneNumber: '+919876543210',
        templateId: NotificationType.WELCOME,
      });

      // Assert
      expect(result.success).toBe(false);
      expect(result.errorMessage).not.toContain('liteapp_secret_xyz');
      expect(result.errorMessage).toContain('[REDACTED]');
      expect(result.errorMessage).toContain('... [TRUNCATED]');
    });

    it('bypasses Secret Manager cache when refreshCredentials is true', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('rotated-wa-secret');
      mockWhatsAppAdapter.send.mockResolvedValue({
        messageId: 'wamid.rotated',
        status: 'accepted',
        final: false,
      });

      // Act
      await service.verifyWhatsApp({
        phoneNumber: '+919876543210',
        templateId: NotificationType.WELCOME,
        refreshCredentials: true,
      });

      // Assert
      expect(mockSecretManager.getSecret).toHaveBeenCalledWith(
        GcpSecretName.LITEAPP_WHATSAPP_KEY,
        { bypassCache: true },
      );
    });
  });

  describe('verifyEmail', () => {
    it('resolves Secret Manager keys for failover chain and returns diagnostic attempts', async () => {
      // Arrange
      const fixedNow = DateUtil.parse('2026-12-14T18:05:00.000Z');
      jest.spyOn(DateUtil, 'now').mockReturnValue(fixedNow);
      mockSecretManager.getSecret.mockImplementation((name: GcpSecretName) => {
        if (name === GcpSecretName.RESEND_API_KEY) return 're_live_key';
        if (name === GcpSecretName.BREVO_API_KEY) return 'xkeysib_live_key';
        return undefined;
      });
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'EMAIL_PROVIDERS') return 'resend,brevo,mailgun';
        if (key === 'MAILGUN_API_KEY') return 'mg_env_key';
        return undefined;
      });
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: true,
        providerUsed: 'brevo',
        attempts: [
          {
            provider: 'resend',
            success: false,
            error: 'Email delivery failed: 401',
          },
          { provider: 'brevo', success: true },
        ],
      });

      // Act
      const result = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.EMAIL_VERIFICATION_OTP,
        placeholders: {
          name: 'Mohit',
          otp: '654321',
        },
      });

      // Assert
      expect(mockEmailService.sendDirectWithDiagnostics).toHaveBeenCalledWith({
        to: 'ops@breathaway.app',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: {
          name: 'Mohit',
          otp: '654321',
          expiresInMinutes: 10,
        },
        provider: undefined,
        apiKeyOverrides: {
          resend: 're_live_key',
          brevo: 'xkeysib_live_key',
          mailgun: 'mg_env_key',
        },
        timeoutMs: 3000,
      });
      expect(result).toEqual({
        success: true,
        templateId: EmailType.EMAIL_VERIFICATION_OTP,
        recipient: 'o••••s@breathaway.app',
        credentialSource: CredentialSource.GCP_SECRET_MANAGER,
        providerUsed: EmailVerificationProvider.BREVO,
        attempts: [
          {
            provider: EmailVerificationProvider.RESEND,
            success: false,
            error: 'Email delivery failed: 401',
          },
          {
            provider: EmailVerificationProvider.BREVO,
            success: true,
            error: undefined,
          },
        ],
        errorMessage: undefined,
        checkedAt: '2026-12-14T18:05:00.000Z',
      });
    });

    it('supports targeting sendgrid directly using ConfigService credentials', async () => {
      // Arrange
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'SENDGRID_API_KEY') return 'SG.env-key';
        return undefined;
      });
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: true,
        providerUsed: 'sendgrid',
        attempts: [{ provider: 'sendgrid', success: true }],
      });

      // Act
      const result = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.SYSTEM_ALERT,
        provider: EmailVerificationProvider.SENDGRID,
        placeholders: {
          alertTitle: 'SendGrid Check',
          alertMessage: 'Testing SendGrid credentials.',
          alertSeverity: 'success',
        },
      });

      // Assert
      expect(mockSecretManager.getSecret).not.toHaveBeenCalled();
      expect(mockEmailService.sendDirectWithDiagnostics).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'sendgrid',
          apiKeyOverrides: { sendgrid: 'SG.env-key' },
        }),
      );
      expect(result.credentialSource).toBe(CredentialSource.ENV_CONFIG);
      expect(result.providerUsed).toBe(EmailVerificationProvider.SENDGRID);
    });

    it('returns structured failure result when all email providers fail', async () => {
      // Arrange
      mockSecretManager.getSecret.mockRejectedValue(new Error('No ADC'));
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: false,
        attempts: [
          {
            provider: 'sendgrid',
            success: false,
            error:
              '[SendGrid] Cannot send email: SENDGRID_API_KEY is not configured',
          },
        ],
        errorMessage:
          '[sendgrid] [SendGrid] Cannot send email: SENDGRID_API_KEY is not configured',
      });

      // Act
      const result = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.WELCOME,
        provider: EmailVerificationProvider.SENDGRID,
      });

      // Assert
      expect(result.success).toBe(false);
      expect(result.credentialSource).toBe(CredentialSource.NONE);
      expect(result.errorMessage).toContain(
        'SENDGRID_API_KEY is not configured',
      );
    });

    it('validates placeholder types and allowedValues for email templates', async () => {
      // Arrange & Act & Assert
      await expect(
        service.verifyEmail({
          email: 'ops@breathaway.app',
          templateId: EmailType.CREDIT_UPDATE,
          placeholders: {
            creditChange: 'not-a-number',
            creditBalance: 10,
          },
        }),
      ).rejects.toThrow(InvalidPlaceholderPayloadException);

      await expect(
        service.verifyEmail({
          email: 'ops@breathaway.app',
          templateId: EmailType.SYSTEM_ALERT,
          placeholders: {
            alertTitle: 'Test',
            alertMessage: 'Msg',
            alertSeverity: 'critical',
          },
        }),
      ).rejects.toThrow(InvalidPlaceholderPayloadException);
    });

    it('propagates fromAddress, httpStatus, and messageId onto response and attempts for success and failure diagnostics', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('re_live_secret');
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValueOnce({
        success: true,
        providerUsed: 'resend',
        fromAddress: 'no-reply@breathaway.in',
        httpStatus: 200,
        messageId: 're_msg_999',
        attempts: [
          {
            provider: 'resend',
            success: true,
            fromAddress: 'no-reply@breathaway.in',
            httpStatus: 200,
            messageId: 're_msg_999',
          },
        ],
      });

      // Act
      const successResult = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.NEW_MATCH,
        provider: EmailVerificationProvider.RESEND,
        placeholders: { name: 'Asha' },
      });

      // Assert
      expect(successResult).toMatchObject({
        success: true,
        providerUsed: EmailVerificationProvider.RESEND,
        fromAddress: 'no-reply@breathaway.in',
        httpStatus: 200,
        messageId: 're_msg_999',
        attempts: [
          {
            provider: EmailVerificationProvider.RESEND,
            success: true,
            fromAddress: 'no-reply@breathaway.in',
            httpStatus: 200,
            messageId: 're_msg_999',
          },
        ],
      });

      // Arrange failure diagnostics
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValueOnce({
        success: false,
        fromAddress: 'no-reply@breathaway.in',
        httpStatus: 403,
        attempts: [
          {
            provider: 'resend',
            success: false,
            error: 'Email delivery failed (HTTP 403): Domain not verified',
            fromAddress: 'no-reply@breathaway.in',
            httpStatus: 403,
          },
        ],
        errorMessage:
          '[resend] Email delivery failed (HTTP 403): Domain not verified',
      });

      // Act
      const failureResult = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.NEW_MATCH,
        provider: EmailVerificationProvider.RESEND,
        placeholders: { name: 'Asha' },
      });

      // Assert
      expect(failureResult).toMatchObject({
        success: false,
        fromAddress: 'no-reply@breathaway.in',
        httpStatus: 403,
        attempts: [
          {
            provider: EmailVerificationProvider.RESEND,
            success: false,
            error: 'Email delivery failed (HTTP 403): Domain not verified',
            fromAddress: 'no-reply@breathaway.in',
            httpStatus: 403,
          },
        ],
      });
    });

    it('coerces valid numeric and boolean strings in placeholders and rejects invalid strings', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('re_live_secret');
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: true,
        providerUsed: 'resend',
        attempts: [{ provider: 'resend', success: true }],
      });

      // Act
      await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.EMAIL_VERIFICATION_OTP,
        provider: EmailVerificationProvider.RESEND,
        placeholders: {
          name: '  Mohit  ',
          otp: '123456',
          expiresInMinutes: '15',
        },
      });

      // Assert numeric string coerced to finite number
      expect(mockEmailService.sendDirectWithDiagnostics).toHaveBeenCalledWith(
        expect.objectContaining({
          templateData: {
            name: 'Mohit',
            otp: '123456',
            expiresInMinutes: 15,
          },
          timeoutMs: 5000,
        }),
      );

      // Boolean string coercion
      await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.LIKE_SENT,
        provider: EmailVerificationProvider.RESEND,
        placeholders: {
          targetMaskedValue: '+91 •••••3210',
          notifyRecipientAnonymously: 'false',
        },
      });

      expect(
        mockEmailService.sendDirectWithDiagnostics,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          templateData: {
            targetMaskedValue: '+91 •••••3210',
            notifyRecipientAnonymously: false,
          },
        }),
      );

      // Invalid numeric string rejected
      await expect(
        service.verifyEmail({
          email: 'ops@breathaway.app',
          templateId: EmailType.CREDIT_UPDATE,
          placeholders: {
            creditChange: 'Infinity',
            creditBalance: '10',
          },
        }),
      ).rejects.toThrow(InvalidPlaceholderPayloadException);
    });

    it('redacts resolved secrets, auth headers, and verbose payloads from diagnostic error messages', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('re_super_secret_token_99');
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: false,
        attempts: [
          {
            provider: 'resend',
            success: false,
            error:
              'Upstream failed with Bearer re_super_secret_token_99 and api_key=re_super_secret_token_99 for ops@breathaway.app ' +
              'X'.repeat(600),
            httpStatus: 401,
          },
        ],
        errorMessage:
          '[resend] Rejected key re_super_secret_token_99 with Basic dXNlcjpwYXNz ' +
          'Y'.repeat(600),
      });

      // Act
      const result = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.WELCOME,
        provider: EmailVerificationProvider.RESEND,
      });

      // Assert
      expect(result.errorMessage).not.toContain('re_super_secret_token_99');
      expect(result.errorMessage).not.toContain('dXNlcjpwYXNz');
      expect(result.errorMessage).toContain('[REDACTED]');
      expect(result.errorMessage).toContain('... [TRUNCATED]');
      expect(result.attempts[0].error).not.toContain(
        're_super_secret_token_99',
      );
      expect(result.attempts[0].error).not.toContain('ops@breathaway.app');
      expect(result.attempts[0].error).toContain('[REDACTED]');
      expect(result.attempts[0].error).toContain('... [TRUNCATED]');
    });

    it('forwards explicit timeoutMs override and handles partial Secret Manager fallback in failover', async () => {
      // Arrange
      mockSecretManager.getSecret.mockImplementation((name: GcpSecretName) => {
        if (name === GcpSecretName.RESEND_API_KEY) {
          return Promise.reject(new Error('Secret version missing'));
        }
        if (name === GcpSecretName.BREVO_API_KEY) {
          return Promise.resolve('xkeysib_live_key');
        }
        return Promise.resolve(undefined);
      });
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'EMAIL_PROVIDERS') return 'resend,brevo';
        if (key === 'RESEND_API_KEY') return 're_env_fallback';
        return undefined;
      });
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: true,
        providerUsed: 'brevo',
        httpStatus: 201,
        messageId: '<brevo-ok>',
        attempts: [
          {
            provider: 'resend',
            success: false,
            error: 'Email delivery failed (HTTP 503): Service Unavailable',
            httpStatus: 503,
          },
          {
            provider: 'brevo',
            success: true,
            httpStatus: 201,
            messageId: '<brevo-ok>',
          },
        ],
      });

      // Act
      const result = await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.WELCOME,
        timeoutMs: 1500,
      });

      // Assert
      expect(mockEmailService.sendDirectWithDiagnostics).toHaveBeenCalledWith(
        expect.objectContaining({
          timeoutMs: 1500,
          apiKeyOverrides: {
            resend: 're_env_fallback',
            brevo: 'xkeysib_live_key',
          },
        }),
      );
      expect(result.credentialSource).toBe(CredentialSource.GCP_SECRET_MANAGER);
      expect(result.providerUsed).toBe(EmailVerificationProvider.BREVO);
      expect(result.attempts).toHaveLength(2);
      expect(result.attempts[0]).toMatchObject({
        provider: EmailVerificationProvider.RESEND,
        success: false,
        httpStatus: 503,
      });
    });

    it('bypasses Secret Manager cache when refreshCredentials is true on verifyEmail', async () => {
      // Arrange
      mockSecretManager.getSecret.mockResolvedValue('re_rotated_key');
      mockEmailService.sendDirectWithDiagnostics.mockResolvedValue({
        success: true,
        providerUsed: 'resend',
        attempts: [{ provider: 'resend', success: true }],
      });

      // Act
      await service.verifyEmail({
        email: 'ops@breathaway.app',
        templateId: EmailType.WELCOME,
        provider: EmailVerificationProvider.RESEND,
        refreshCredentials: true,
      });

      // Assert
      expect(mockSecretManager.getSecret).toHaveBeenCalledWith(
        GcpSecretName.RESEND_API_KEY,
        { bypassCache: true },
      );
    });
  });
});
