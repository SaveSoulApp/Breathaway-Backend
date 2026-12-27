import { GUARDS_METADATA } from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from '@nestjs/throttler/dist/throttler.constants';
import { ClsService } from 'nestjs-cls';

import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import {
  STATUS_TEMPLATE_DISCOVERY_THROTTLE,
  STATUS_VERIFY_THROTTLE,
} from '../constants';
import { CredentialSource, EmailVerificationProvider } from '../enums';
import { StatusController } from '../status.controller';
import { StatusService } from '../status.service';

describe('StatusController', () => {
  let controller: StatusController;
  let service: jest.Mocked<StatusService>;

  beforeEach(async () => {
    const mockService = {
      listWhatsAppTemplates: jest.fn(),
      getWhatsAppTemplate: jest.fn(),
      verifyWhatsApp: jest.fn(),
      listEmailTemplates: jest.fn(),
      getEmailTemplate: jest.fn(),
      verifyEmail: jest.fn(),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [StatusController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: StatusService, useValue: mockService },
        { provide: LoggerService, useValue: loggerServiceMock },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<StatusController>(StatusController);
    service = module.get(StatusService);
  });

  it('enforces AdminOidcAuthGuard and @SkipClientIdentity() at class level', () => {
    // Arrange & Act
    const guards = Reflect.getMetadata(GUARDS_METADATA, StatusController);
    const skipClientIdentity = Reflect.getMetadata(
      SKIP_CLIENT_IDENTITY_META,
      StatusController,
    );

    // Assert
    expect(guards).toContain(AdminOidcAuthGuard);
    expect(skipClientIdentity).toBe(true);
  });

  it('delegates WhatsApp template listing and single lookup to StatusService', () => {
    // Arrange
    const expectedList = [
      {
        templateId: NotificationType.WELCOME,
        templateName: 'breathaway_new_user_login',
        language: 'en',
        description: 'Welcome',
        placeholders: [],
      },
    ];
    service.listWhatsAppTemplates.mockReturnValue(expectedList);
    service.getWhatsAppTemplate.mockReturnValue(expectedList[0]);

    // Act & Assert
    expect(controller.listWhatsAppTemplates()).toEqual(expectedList);
    expect(controller.getWhatsAppTemplate(NotificationType.WELCOME)).toEqual(
      expectedList[0],
    );
    expect(service.getWhatsAppTemplate).toHaveBeenCalledWith(
      NotificationType.WELCOME,
    );
  });

  it('delegates verifyWhatsApp to StatusService', async () => {
    // Arrange
    const payload = {
      phoneNumber: '+919876543210',
      templateId: NotificationType.WELCOME,
    };
    const expected = {
      success: true,
      templateId: NotificationType.WELCOME,
      templateName: 'breathaway_new_user_login',
      language: 'en',
      recipient: '91****3210',
      credentialSource: CredentialSource.GCP_SECRET_MANAGER,
      messageId: 'wamid.1',
      providerStatus: 'accepted',
      final: false,
      checkedAt: '2026-12-14T18:00:00.000Z',
    };
    service.verifyWhatsApp.mockResolvedValue(expected);

    // Act
    const result = await controller.verifyWhatsApp(payload);

    // Assert
    expect(service.verifyWhatsApp).toHaveBeenCalledWith(payload);
    expect(result).toEqual(expected);
  });

  it('delegates Email template listing, single lookup, and verification to StatusService', async () => {
    // Arrange
    const templateMeta = {
      templateId: EmailType.WELCOME,
      templateFile: 'welcome',
      subjectTemplate: 'Welcome',
      description: 'Welcome email',
      placeholders: [],
    };
    service.listEmailTemplates.mockReturnValue([templateMeta]);
    service.getEmailTemplate.mockReturnValue(templateMeta);

    const verifyPayload = {
      email: 'ops@breathaway.app',
      templateId: EmailType.WELCOME,
      provider: EmailVerificationProvider.RESEND,
    };
    const verifyResult = {
      success: true,
      templateId: EmailType.WELCOME,
      recipient: 'o••••s@breathaway.app',
      credentialSource: CredentialSource.GCP_SECRET_MANAGER,
      providerUsed: EmailVerificationProvider.RESEND,
      attempts: [{ provider: EmailVerificationProvider.RESEND, success: true }],
      checkedAt: '2026-12-14T18:00:00.000Z',
    };
    service.verifyEmail.mockResolvedValue(verifyResult);

    // Act & Assert
    expect(controller.listEmailTemplates()).toEqual([templateMeta]);
    expect(controller.getEmailTemplate(EmailType.WELCOME)).toEqual(
      templateMeta,
    );
    await expect(controller.verifyEmail(verifyPayload)).resolves.toEqual(
      verifyResult,
    );
    expect(service.verifyEmail).toHaveBeenCalledWith(verifyPayload);
  });

  describe('Throttle Metadata Verification', () => {
    it('applies discovery throttle limits at the controller class level', () => {
      expect(
        Reflect.getMetadata(THROTTLER_LIMIT + 'short', StatusController),
      ).toBe(STATUS_TEMPLATE_DISCOVERY_THROTTLE.short.limit);
      expect(
        Reflect.getMetadata(THROTTLER_TTL + 'short', StatusController),
      ).toBe(STATUS_TEMPLATE_DISCOVERY_THROTTLE.short.ttl);
      expect(
        Reflect.getMetadata(THROTTLER_LIMIT + 'long', StatusController),
      ).toBe(STATUS_TEMPLATE_DISCOVERY_THROTTLE.long.limit);
    });

    it('applies strict STATUS_VERIFY_THROTTLE limits on verifyWhatsApp and verifyEmail', () => {
      const verifyWhatsAppMethod = StatusController.prototype.verifyWhatsApp;
      const verifyEmailMethod = StatusController.prototype.verifyEmail;

      for (const method of [verifyWhatsAppMethod, verifyEmailMethod]) {
        expect(Reflect.getMetadata(THROTTLER_LIMIT + 'short', method)).toBe(
          STATUS_VERIFY_THROTTLE.short.limit,
        );
        expect(Reflect.getMetadata(THROTTLER_LIMIT + 'medium', method)).toBe(
          STATUS_VERIFY_THROTTLE.medium.limit,
        );
        expect(Reflect.getMetadata(THROTTLER_LIMIT + 'long', method)).toBe(
          STATUS_VERIFY_THROTTLE.long.limit,
        );
        expect(Reflect.getMetadata(THROTTLER_TTL + 'short', method)).toBe(
          STATUS_VERIFY_THROTTLE.short.ttl,
        );
        expect(Reflect.getMetadata(THROTTLER_TTL + 'medium', method)).toBe(
          STATUS_VERIFY_THROTTLE.medium.ttl,
        );
        expect(Reflect.getMetadata(THROTTLER_TTL + 'long', method)).toBe(
          STATUS_VERIFY_THROTTLE.long.ttl,
        );
      }
    });
  });
});
