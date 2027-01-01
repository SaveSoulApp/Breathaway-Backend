import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  DevicePlatform,
  DisputeStatus,
  DisputeType,
  IdentityType,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { UserWelcomeEvent } from '@modules/auth/events';
import { ChatMessageSentEvent } from '@modules/chats/events';
import {
  CreditBundleExpiringEvent,
  CreditsPurchasedEvent,
  CreditsUsedEvent,
} from '@modules/credits/events';
import { DeviceAddedEvent } from '@modules/devices/events';
import {
  EmailVerificationRequestedEvent,
  IdentityAddedEvent,
  IdentityRemovedEvent,
} from '@modules/identities/events';
import {
  InstagramIdentityLinkedEvent,
  InstagramVerificationFailedEvent,
} from '@modules/identity-workflows/events';
import { LikeSentEvent, LikeWithdrawnEvent } from '@modules/likes/events';
import { LikesExpiredEvent } from '@modules/maintenance/events';
import { MatchCreatedEvent } from '@modules/match-resolver/events';
import {
  PaymentDisputedEvent,
  PaymentDisputeResolvedEvent,
  PaymentRefundedEvent,
} from '@modules/payments/events';
import { PreferencesService } from '@modules/preferences/preferences.service';
import { DsarExportCompletedEvent } from '@modules/users/events';

import { EmailService } from '../email/email.service';
import { EmailType } from '../enums/email-type.enum';
import { NotificationCategory } from '../enums/notification-category.enum';
import { NotificationChannel } from '../enums/notification-channel.enum';
import { NotificationPriority } from '../enums/notification-priority.enum';
import { NotificationType } from '../enums/notification-type.enum';
import { NotificationEventsListener } from '../listeners/notification-events.listener';
import { NotificationsService } from '../notifications.service';
import { WhatsAppProviderService } from '../providers/whatsapp.provider.service';

describe('NotificationEventsListener', () => {
  let listener: NotificationEventsListener;
  let prisma: MockPrismaService;
  let notificationsService: jest.Mocked<NotificationsService>;
  let configService: { get: jest.Mock };
  let emailService: { sendDirect: jest.Mock };
  let preferencesService: { getPreferences: jest.Mock };
  let whatsAppProvider: { sendDirectPhone: jest.Mock };
  let identityCryptoService: {
    decryptText: jest.Mock;
    decryptPublicValue: jest.Mock;
  };
  let contextualLogger: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    debug: jest.Mock;
    info: jest.Mock;
    event: jest.Mock;
    verbose: jest.Mock;
  };

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      event: jest.fn(),
      verbose: jest.fn(),
    };

    const mockLogger = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockNotificationsService = {
      dispatch: jest.fn().mockResolvedValue(undefined),
    };

    configService = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          WHATSAPP_LIKE_NOTIFICATION_ENABLED: true,
          WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS: 7,
          WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES: '["+91"]',
        };
        return values[key] ?? defaultValue;
      }),
    };

    preferencesService = {
      getPreferences: jest.fn().mockResolvedValue({
        pushEnabled: true,
        whatsappEnabled: true,
        smsEnabled: true,
        emailEnabled: true,
      }),
    };

    whatsAppProvider = {
      sendDirectPhone: jest.fn().mockResolvedValue(true),
    };

    emailService = {
      sendDirect: jest.fn().mockResolvedValue(undefined),
    };

    identityCryptoService = {
      decryptText: jest.fn().mockImplementation((val?: string | null) => {
        if (!val) return Promise.resolve(null);
        if (val.startsWith('enc:v1:')) {
          const parts = val.split(':');
          return Promise.resolve(parts[parts.length - 1]);
        }
        return Promise.resolve(val);
      }),
      decryptPublicValue: jest.fn().mockResolvedValue('+919876543210'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationEventsListener,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: NotificationsService, useValue: mockNotificationsService },
        { provide: LoggerService, useValue: mockLogger },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: IdentityCryptoService,
          useValue: identityCryptoService,
        },
        { provide: ConfigService, useValue: configService },
        { provide: PreferencesService, useValue: preferencesService },
        { provide: WhatsAppProviderService, useValue: whatsAppProvider },
        { provide: EmailService, useValue: emailService },
      ],
    }).compile();

    listener = module.get<NotificationEventsListener>(
      NotificationEventsListener,
    );
    prisma = module.get(PrismaService);
    notificationsService = module.get(NotificationsService);
    prisma.match.findUnique.mockResolvedValue(null as never);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(listener).toBeDefined();
  });

  describe('handleDeviceAdded', () => {
    it('should dispatch DEVICE_ADDED notification with resolved user firstName', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Alice',
      } as never);

      const event = new DeviceAddedEvent(
        'user-1',
        DevicePlatform.IOS,
        'dev-123',
        '1.0.0',
      );

      await listener.handleDeviceAdded(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.DEVICE_ADDED,
          category: NotificationCategory.SECURITY,
          priority: NotificationPriority.HIGH,
          channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Alice',
            platform: DevicePlatform.IOS,
            deviceId: 'dev-123',
            appVersion: '1.0.0',
          }),
        }),
      );
    });

    it('should catch and log error if dispatch fails', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Alice',
      } as never);
      notificationsService.dispatch.mockRejectedValue(
        new Error('Dispatch error'),
      );

      const event = new DeviceAddedEvent('user-1', DevicePlatform.IOS);

      await expect(listener.handleDeviceAdded(event)).resolves.not.toThrow();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch DEVICE_ADDED notification',
        expect.anything(),
      );
    });
  });

  describe('handleLikeSent', () => {
    it('should dispatch LIKE_SENT notification to sender with resolved firstName', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Bob',
      } as never);

      const event = new LikeSentEvent(
        'user-1',
        '+1***99',
        'Gym Buddy',
        'ROMANTIC',
        new Date('2026-10-01'),
      );

      await listener.handleLikeSent(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.LIKE_SENT,
          category: NotificationCategory.SOCIAL,
          channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Bob',
            targetMaskedValue: '+1***99',
            targetLabel: 'Gym Buddy',
            intent: 'ROMANTIC',
            notifyRecipientAnonymously: true,
          }),
        }),
      );
    });

    it('should forward notifyRecipientAnonymously: false in LIKE_SENT payload when sender opts out', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Bob',
      } as never);

      const event = new LikeSentEvent(
        'user-1',
        '+1***99',
        'Gym Buddy',
        'ROMANTIC',
        new Date('2026-10-01'),
        undefined,
        undefined,
        false,
        false,
      );

      await listener.handleLikeSent(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.LIKE_SENT,
          payload: expect.objectContaining({
            notifyRecipientAnonymously: false,
          }),
        }),
      );
    });

    it('should suppress LIKE_RECEIVED WhatsApp notification when sender opts out (notifyRecipientAnonymously=false)', async () => {
      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
        'like-1',
        false,
        false, // notifyRecipientAnonymously = false
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Sender opted out of notifying recipient anonymously; skipping WhatsApp like notification',
        expect.objectContaining({
          senderUserId: 'sender-user-1',
          targetIdentityId: 'identity-1',
          step: 'skip_sender_opt_out',
        }),
      );
    });

    it('should suppress LIKE_RECEIVED WhatsApp notification when like results in an immediate match (isMatched=true)', async () => {
      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
        'like-1',
        true, // isMatched = true
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Like resulted in an immediate reciprocal match; skipping LIKE_RECEIVED WhatsApp notification to avoid duplicate alert and buffer consumption',
        expect.objectContaining({
          senderUserId: 'sender-user-1',
          targetIdentityId: 'identity-1',
          step: 'skip_matched_like',
        }),
      );
    });

    it('should not dispatch WhatsApp notification to recipient when WHATSAPP_LIKE_NOTIFICATION_ENABLED is false', async () => {
      configService.get.mockImplementation(
        (key: string, defaultValue?: unknown) => {
          if (key === 'WHATSAPP_LIKE_NOTIFICATION_ENABLED') return false;
          return defaultValue;
        },
      );

      const event = new LikeSentEvent(
        'user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'WhatsApp like notification is disabled via configuration',
        expect.anything(),
      );
    });

    it('should not dispatch WhatsApp notification when target identity is soft-deleted', async () => {
      prisma.identity.findFirst.mockResolvedValue(null);

      const event = new LikeSentEvent(
        'user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-deleted',
      );

      await listener.handleLikeSent(event);

      expect(prisma.identity.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'identity-deleted', deletedAt: null },
        }),
      );
      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Target identity for like notification not found in database',
        expect.anything(),
      );
    });

    it('should not dispatch WhatsApp notification when target identity is not of type PHONE', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.EMAIL,
        userId: null,
        publicValueHash: 'hash-1',
      } as never);

      const event = new LikeSentEvent(
        'user-1',
        't***@gmail.com',
        null,
        'ROMANTIC',
        null,
        'identity-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Target identity is not of type PHONE, skipping WhatsApp notification',
        expect.anything(),
      );
    });

    it('should suppress WhatsApp notification when an active block exists between sender and target user', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: 'target-user-1',
        publicValueHash: Buffer.from('hash-1'),
        publicValueCiphertext: Buffer.from('cipher'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('key'),
        publicValueKeyId: 'k1',
      } as never);
      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );
      prisma.block.findFirst.mockResolvedValue({ id: 'block-1' } as never);

      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(preferencesService.getPreferences).not.toHaveBeenCalled();
    });

    it('should not dispatch WhatsApp notification when recipient phone country code is not in allowlist', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: null,
        publicValueHash: 'hash-1',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+14155552671', // US number
      );

      const event = new LikeSentEvent(
        'user-1',
        '+1***71',
        null,
        'ROMANTIC',
        null,
        'identity-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Recipient phone is not in allow-listed country codes, skipping WhatsApp notification',
        expect.anything(),
      );
    });

    it('should dispatch WhatsApp notification to Singapore (+65) recipient when Singapore is allow-listed and memoize config', async () => {
      configService.get.mockImplementation(
        (key: string, defaultValue?: unknown) => {
          if (key === 'WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES') {
            return '["+91", "+65"]';
          }
          if (key === 'WHATSAPP_LIKE_NOTIFICATION_ENABLED') return true;
          return defaultValue;
        },
      );

      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-sg-1',
        type: IdentityType.PHONE,
        userId: null,
        publicValueHash: 'hash-sg-recipient',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: null,
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValue('+6581234567');

      const event = new LikeSentEvent(
        'sender-user-1',
        '+65***67',
        null,
        'ROMANTIC',
        null,
        'identity-sg-1',
        'like-sg-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledTimes(1);
      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '6581234567',
          dedupKey: `whatsapp:like_buffer:${Buffer.from(
            'hash-sg-recipient',
          ).toString('hex')}`,
        }),
      );

      // Verify second invocation uses memoized calling codes without issues
      await listener.handleLikeSent(event);
      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledTimes(2);
    });

    it('should support ISO-2 country codes in allowlist (e.g. "SG, IN")', async () => {
      configService.get.mockImplementation(
        (key: string, defaultValue?: unknown) => {
          if (key === 'WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES') {
            return 'SG, IN';
          }
          if (key === 'WHATSAPP_LIKE_NOTIFICATION_ENABLED') return true;
          return defaultValue;
        },
      );

      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-sg-2',
        type: IdentityType.PHONE,
        userId: null,
        publicValueHash: 'hash-sg-2',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: null,
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+6581234567',
      );

      const event = new LikeSentEvent(
        'sender-user-1',
        '+65***67',
        null,
        'ROMANTIC',
        null,
        'identity-sg-2',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '6581234567',
        }),
      );
    });

    it('should dispatch WhatsApp notification to recipient (+91) when unregistered (without name placeholder)', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: null, // Unregistered user
        publicValueHash: 'hash-indian-recipient',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: null,
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );

      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
        'like-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledTimes(1);
      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledWith({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        params: undefined,
        dedupKey: `whatsapp:like_buffer:${Buffer.from(
          'hash-indian-recipient',
        ).toString('hex')}`,
        dedupTtlSeconds: 7 * 86400,
        userId: null,
        referenceType: 'LIKE',
        referenceId: 'like-1',
      });
    });

    it('should dispatch WhatsApp notification to recipient (+91) with firstName when registered', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: 'recipient-user-2',
        publicValueHash: 'hash-indian-registered',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: {
          profile: {
            firstName: 'enc:v1:Anamika',
          },
        },
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );

      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
        'like-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledTimes(1);
      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledWith({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        params: { name: 'Anamika' },
        dedupKey: `whatsapp:like_buffer:${Buffer.from(
          'hash-indian-registered',
        ).toString('hex')}`,
        dedupTtlSeconds: 7 * 86400,
        userId: 'recipient-user-2',
        referenceType: 'LIKE',
        referenceId: 'like-1',
      });
    });

    it('should dispatch LIKE_RECEIVED_WITH_HINT using shared 7-day buffer when senderMaskedHint is provided', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: 'recipient-user-2',
        publicValueHash: 'hash-indian-hint',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: {
          profile: {
            firstName: 'enc:v1:Anamika',
          },
        },
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );

      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
        'like-1',
        false,
        true,
        '91999XXXXXXX',
        IdentityType.PHONE,
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledTimes(1);
      expect(whatsAppProvider.sendDirectPhone).toHaveBeenCalledWith({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED_WITH_HINT,
        params: {
          name: 'Anamika',
          maskedHint: '91999XXXXXXX',
          hintIdentityType: IdentityType.PHONE,
        },
        dedupKey: `whatsapp:like_buffer:${Buffer.from(
          'hash-indian-hint',
        ).toString('hex')}`,
        dedupTtlSeconds: 7 * 86400,
        userId: 'recipient-user-2',
        referenceType: 'LIKE',
        referenceId: 'like-1',
      });
    });

    it('should not dispatch WhatsApp notification when registered recipient disabled whatsapp in preferences', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'identity-1',
        type: IdentityType.PHONE,
        userId: 'recipient-user-2',
        publicValueHash: 'hash-indian-optout',
        publicValueCiphertext: 'cipher',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'key',
        publicValueKeyId: 'k1',
        user: { profile: { firstName: 'Anamika' } },
      } as never);

      identityCryptoService.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );

      preferencesService.getPreferences.mockResolvedValueOnce({
        whatsappEnabled: false,
      });

      const event = new LikeSentEvent(
        'sender-user-1',
        '+91***10',
        null,
        'ROMANTIC',
        null,
        'identity-1',
      );

      await listener.handleLikeSent(event);

      expect(whatsAppProvider.sendDirectPhone).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Recipient user has WhatsApp notifications disabled in preferences',
        expect.anything(),
      );
    });
  });

  describe('handleLikeWithdrawn', () => {
    it('should dispatch LIKE_WITHDRAWN notification with resolved sender firstName', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Bob',
      } as never);

      const event = new LikeWithdrawnEvent('user-1', '+1***99', 'Gym Buddy');

      await listener.handleLikeWithdrawn(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.LIKE_WITHDRAWN,
          category: NotificationCategory.SOCIAL,
          channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Bob',
            targetMaskedValue: '+1***99',
            targetLabel: 'Gym Buddy',
          }),
        }),
      );
    });
  });

  describe('handleMatchCreated', () => {
    it('should dispatch NEW_MATCH notifications to both users with customized display names', async () => {
      prisma.userProfile.findMany.mockResolvedValue([
        { userId: 'user-1', firstName: 'Alice' },
        { userId: 'user-2', firstName: 'Bob' },
      ] as never);

      const event = new MatchCreatedEvent(
        'match-100',
        'user-1',
        'user-2',
        'Bob from Coffee Shop',
        null,
      );

      await listener.handleMatchCreated(event);

      // Dispatch for User One
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MATCH,
          channels: [
            NotificationChannel.PUSH,
            NotificationChannel.EMAIL,
            NotificationChannel.WHATSAPP,
          ],
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Alice',
            matchName: 'Bob from Coffee Shop',
            matchId: 'match-100',
          }),
        }),
      );

      // Dispatch for User Two
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MATCH,
          channels: [
            NotificationChannel.PUSH,
            NotificationChannel.EMAIL,
            NotificationChannel.WHATSAPP,
          ],
          userIds: ['user-2'],
          payload: expect.objectContaining({
            name: 'Bob',
            matchName: 'Alice',
            matchId: 'match-100',
          }),
        }),
      );
    });

    it('should resolve and format target identities (Instagram @handle and Phone +E.164) and omit "someone" when names are absent', async () => {
      // Both users have no profile firstName
      prisma.userProfile.findMany.mockResolvedValue([]);

      prisma.match.findUnique.mockResolvedValue({
        id: 'match-200',
        likeOne: {
          targetIdentity: {
            type: IdentityType.INSTAGRAM,
            publicValueCiphertext: Buffer.from('cipher-ig'),
            publicValueIv: Buffer.from('iv-ig'),
            publicValueTag: Buffer.from('tag-ig'),
            publicValueWrappedKey: Buffer.from('wrapped-ig'),
            publicValueKeyId: 'key-ig',
          },
        },
        likeTwo: {
          targetIdentity: {
            type: IdentityType.PHONE,
            publicValueCiphertext: Buffer.from('cipher-ph'),
            publicValueIv: Buffer.from('iv-ph'),
            publicValueTag: Buffer.from('tag-ph'),
            publicValueWrappedKey: Buffer.from('wrapped-ph'),
            publicValueKeyId: 'key-ph',
          },
        },
      } as never);

      identityCryptoService.decryptPublicValue
        .mockResolvedValueOnce('rahul.dravid') // Instagram without @
        .mockResolvedValueOnce('918765432345'); // Phone without +

      const event = new MatchCreatedEvent(
        'match-200',
        'user-1',
        'user-2',
        null,
        null,
      );

      await listener.handleMatchCreated(event);

      // User 1 liked User 2's Instagram -> matchName should be @rahul.dravid, name should be empty
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MATCH,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: '',
            matchName: '@rahul.dravid',
            matchId: 'match-200',
          }),
        }),
      );

      // User 2 liked User 1's Phone -> matchName should be +918765432345, name should be empty
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MATCH,
          userIds: ['user-2'],
          payload: expect.objectContaining({
            name: '',
            matchName: '+918765432345',
            matchId: 'match-200',
          }),
        }),
      );
    });
  });

  describe('handleIdentityAdded', () => {
    it('should dispatch IDENTITY_ADDED notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Charlie',
      } as never);

      const event = new IdentityAddedEvent(
        'user-1',
        'Email',
        'c***@example.com',
        true,
      );

      await listener.handleIdentityAdded(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.IDENTITY_ADDED,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Charlie',
            identityType: 'Email',
            maskedValue: 'c***@example.com',
            isVerified: true,
          }),
        }),
      );
    });
  });

  describe('handleIdentityRemoved', () => {
    it('should dispatch IDENTITY_REMOVED notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Charlie',
      } as never);

      const event = new IdentityRemovedEvent(
        'user-1',
        'Email',
        'c***@example.com',
      );

      await listener.handleIdentityRemoved(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.IDENTITY_REMOVED,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Charlie',
            identityType: 'Email',
            maskedValue: 'c***@example.com',
          }),
        }),
      );
    });
  });

  describe('handleUserWelcome', () => {
    it('should dispatch WELCOME notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Diana',
      } as never);

      const event = new UserWelcomeEvent('user-1');

      await listener.handleUserWelcome(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.WELCOME,
          channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Diana',
          }),
        }),
      );
    });
  });

  describe('handleCreditsPurchased', () => {
    it('should dispatch CREDITS_PURCHASED notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Eve',
      } as never);

      const event = new CreditsPurchasedEvent(
        'user-1',
        50,
        150,
        'order-999',
        new Date('2026-12-31'),
      );

      await listener.handleCreditsPurchased(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.CREDITS_PURCHASED,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Eve',
            creditsAdded: 50,
            creditBalance: 150,
            transactionId: 'order-999',
          }),
        }),
      );
    });
  });

  describe('handleCreditsUsed', () => {
    it('should dispatch CREDITS_USED notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Eve',
      } as never);

      const event = new CreditsUsedEvent('user-1', 10, 140);

      await listener.handleCreditsUsed(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.CREDITS_USED,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Eve',
            creditsUsed: 10,
            creditBalance: 140,
          }),
        }),
      );
    });
  });

  describe('handleLikesExpired', () => {
    it('should dispatch LIKES_EXPIRED notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Frank',
      } as never);

      const event = new LikesExpiredEvent('user-1', 5, '2026-06-01');

      await listener.handleLikesExpired(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.LIKES_EXPIRED,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Frank',
            count: 5,
            expiryDate: '2026-06-01',
          }),
        }),
      );
    });
  });

  describe('handleCreditBundleExpiring', () => {
    it('should dispatch BUNDLE_EXPIRY_WARNING notification', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Grace',
      } as never);

      const event = new CreditBundleExpiringEvent(
        'user-1',
        25,
        '2026-07-01',
        2,
        'warning',
        true,
      );

      await listener.handleCreditBundleExpiring(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.BUNDLE_EXPIRY_WARNING,
          userIds: ['user-1'],
          payload: expect.objectContaining({
            name: 'Grace',
            count: 25,
            expiryDate: '2026-07-01',
            daysRemaining: 2,
            urgency: 'warning',
            isUrgent: true,
          }),
        }),
      );
    });
  });

  describe('handleChatMessageSent', () => {
    it('should dispatch NEW_MESSAGE notification with preview and match route link', async () => {
      prisma.userProfile.findUnique
        .mockResolvedValueOnce({ firstName: 'Bob' } as never)
        .mockResolvedValueOnce({ firstName: 'Alice' } as never);

      const event = new ChatMessageSentEvent(
        'msg-1',
        'room-1',
        'match-1',
        'sender-user',
        'recipient-user',
        'Hey there! How are you doing today?',
      );

      await listener.handleChatMessageSent(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MESSAGE,
          category: NotificationCategory.SOCIAL,
          priority: NotificationPriority.HIGH,
          channels: [NotificationChannel.PUSH],
          userIds: ['recipient-user'],
          link: '/matches/match-1',
          payload: expect.objectContaining({
            name: 'Bob',
            senderName: 'Alice',
            messagePreview: 'Hey there! How are you doing today?',
            roomId: 'room-1',
            matchId: 'match-1',
            chatUrl: '/matches/match-1',
            link: '/matches/match-1',
          }),
        }),
      );
    });

    it('should truncate preview if message content is long', async () => {
      prisma.userProfile.findUnique
        .mockResolvedValueOnce({ firstName: 'Bob' } as never)
        .mockResolvedValueOnce({ firstName: 'Alice' } as never);

      const longContent = 'A'.repeat(100);
      const event = new ChatMessageSentEvent(
        'msg-2',
        'room-1',
        'match-1',
        'sender-user',
        'recipient-user',
        longContent,
      );

      await listener.handleChatMessageSent(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_MESSAGE,
          payload: expect.objectContaining({
            messagePreview: `${'A'.repeat(77)}...`,
          }),
        }),
      );
    });

    it('should handle errors gracefully without throwing', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Bob',
      } as never);
      notificationsService.dispatch.mockRejectedValue(
        new Error('Dispatch error'),
      );

      const event = new ChatMessageSentEvent(
        'msg-3',
        'room-1',
        'match-1',
        'sender-user',
        'recipient-user',
        'Hello',
      );

      await expect(
        listener.handleChatMessageSent(event),
      ).resolves.not.toThrow();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch NEW_MESSAGE notification',
        expect.anything(),
      );
    });
  });

  describe('handleDsarExportCompleted', () => {
    it('should dispatch DSAR_EXPORT_READY notification with resolved user firstName', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Alice',
      } as never);

      const expiresAt = new Date('2026-10-25T12:00:00Z');
      const event = new DsarExportCompletedEvent(
        'user-1',
        'export-123',
        expiresAt,
      );

      await listener.handleDsarExportCompleted(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
          userIds: ['user-1'],
          type: NotificationType.DSAR_EXPORT_READY,
          category: NotificationCategory.SECURITY,
          priority: NotificationPriority.HIGH,
          link: '/settings/privacy',
          payload: expect.objectContaining({
            name: 'Alice',
            expiresAt: expiresAt.toUTCString(),
            link: '/settings/privacy',
          }),
        }),
      );
    });

    it('should handle errors gracefully without throwing', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Alice',
      } as never);
      notificationsService.dispatch.mockRejectedValue(
        new Error('Dispatch error'),
      );

      const event = new DsarExportCompletedEvent(
        'user-1',
        'export-123',
        new Date('2026-10-25T12:00:00Z'),
      );

      await expect(
        listener.handleDsarExportCompleted(event),
      ).resolves.not.toThrow();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch DSAR export ready notification',
        expect.anything(),
      );
    });
  });

  describe('handleEmailVerificationRequested', () => {
    it('should dispatch email verification OTP with resolved user firstName', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({
        firstName: 'Bob',
      } as never);

      const event = new EmailVerificationRequestedEvent(
        'user-1',
        'bob@example.com',
        '482910',
        600,
      );

      await listener.handleEmailVerificationRequested(event);

      expect(emailService.sendDirect).toHaveBeenCalledWith({
        to: 'bob@example.com',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: {
          name: 'Bob',
          otp: '482910',
          expiresInMinutes: 10,
        },
      });
    });

    it('should handle errors gracefully without throwing', async () => {
      prisma.userProfile.findUnique.mockResolvedValue(null as never);
      emailService.sendDirect.mockRejectedValue(new Error('Brevo down'));

      const event = new EmailVerificationRequestedEvent(
        'user-1',
        'bob@example.com',
        '482910',
        600,
      );

      await expect(
        listener.handleEmailVerificationRequested(event),
      ).resolves.not.toThrow();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch email verification OTP',
        expect.anything(),
      );
    });
  });

  describe('handleInstagramIdentityLinked', () => {
    it('should dispatch PUSH SYSTEM_ALERT when Instagram identity is linked', async () => {
      const event = new InstagramIdentityLinkedEvent('user-1', 'jane_doe');

      await listener.handleInstagramIdentityLinked(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith({
        userIds: ['user-1'],
        channels: [NotificationChannel.PUSH],
        title: 'Instagram Connected',
        body: 'Your Instagram identity (@jane_doe) has been successfully linked to your account.',
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
      });
    });

    it('should log error gracefully when dispatch fails', async () => {
      notificationsService.dispatch.mockRejectedValue(
        new Error('Dispatch error'),
      );
      const event = new InstagramIdentityLinkedEvent('user-1', 'jane_doe');

      await expect(
        listener.handleInstagramIdentityLinked(event),
      ).resolves.not.toThrow();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch Instagram connected notification',
        expect.objectContaining({
          userId: 'user-1',
          step: 'handle_instagram_identity_linked',
        }),
      );
    });
  });

  describe('handleInstagramVerificationFailed', () => {
    it('should dispatch mismatch alert when reason is HANDLE_MISMATCH', async () => {
      const event = new InstagramVerificationFailedEvent(
        'user-1',
        'actual_user',
        'HANDLE_MISMATCH',
        'expected_user',
      );

      await listener.handleInstagramVerificationFailed(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith({
        userIds: ['user-1'],
        channels: [NotificationChannel.PUSH],
        title: 'Instagram Verification Failed',
        body: 'The Instagram account you messaged from (@actual_user) does not match the handle you entered (@expected_user).',
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
      });
    });

    it('should dispatch conflict alert when reason is ALREADY_CLAIMED', async () => {
      const event = new InstagramVerificationFailedEvent(
        'user-1',
        'taken_user',
        'ALREADY_CLAIMED',
      );

      await listener.handleInstagramVerificationFailed(event);

      expect(notificationsService.dispatch).toHaveBeenCalledWith({
        userIds: ['user-1'],
        channels: [NotificationChannel.PUSH],
        title: 'Instagram Verification Failed',
        body: 'The Instagram account (@taken_user) is already linked to another account.',
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
      });
    });
  });

  describe('payment refund and dispute notifications', () => {
    it('should dispatch PAYMENT_REFUNDED email and push when userId is present', async () => {
      await listener.handlePaymentRefunded(
        new PaymentRefundedEvent(
          'user-1',
          'order-1',
          'ref-1',
          'tx-ref-1',
          5000,
          'USD',
          5,
          true,
        ),
      );

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user-1'],
          channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
          type: NotificationType.PAYMENT_REFUNDED,
        }),
      );
    });

    it('should not notify customer or counterpart for INQUIRY disputes', async () => {
      await listener.handlePaymentDisputed(
        new PaymentDisputedEvent(
          'user-1',
          'order-1',
          'disp-1',
          'dp_inq_1',
          5000,
          'USD',
          0,
          0,
          0,
          false,
          DisputeType.INQUIRY,
          new Date('2027-01-10T00:00:00Z'),
          ['counterpart-1'],
        ),
      );

      expect(notificationsService.dispatch).not.toHaveBeenCalled();
    });

    it('should email held user and send neutral push to counterparts for formal CHARGEBACK', async () => {
      await listener.handlePaymentDisputed(
        new PaymentDisputedEvent(
          'user-1',
          'order-1',
          'disp-2',
          'dp_cb_1',
          5000,
          'USD',
          4,
          1,
          1,
          true,
          DisputeType.CHARGEBACK,
          new Date('2027-01-10T00:00:00Z'),
          ['counterpart-1'],
        ),
      );

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user-1'],
          channels: [NotificationChannel.EMAIL],
          type: NotificationType.ACCOUNT_DISPUTE_HOLD,
        }),
      );
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['counterpart-1'],
          channels: [NotificationChannel.PUSH],
          type: NotificationType.MATCH_ENDED_NEUTRAL,
        }),
      );
    });

    it('should email user when dispute is resolved', async () => {
      await listener.handlePaymentDisputeResolved(
        new PaymentDisputeResolvedEvent(
          'user-1',
          'order-1',
          'disp-2',
          DisputeStatus.WON,
          4,
          1,
          1,
          true,
        ),
      );

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user-1'],
          channels: [NotificationChannel.EMAIL],
          type: NotificationType.PAYMENT_DISPUTE_RESOLVED,
        }),
      );
    });
  });
});
