import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis/redis.service';

import { SendNotificationRequestDto } from '../../dto/request/send-notification.request.dto';
import { NotificationCategory } from '../../enums/notification-category.enum';
import { NotificationType } from '../../enums/notification-type.enum';
import { WhatsAppProviderService } from '../../providers/whatsapp.provider.service';
import { NotificationRecipientResolverService } from '../../recipient/notification-recipient-resolver.service';
import {
  IWhatsAppAdapter,
  WHATSAPP_ADAPTER_TOKEN,
} from '../../whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppDeliveryRetryService } from '../../whatsapp/whatsapp-delivery-retry.service';
import { WhatsAppSendError } from '../../whatsapp/whatsapp-delivery.errors';

describe('WhatsAppProviderService', () => {
  let service: WhatsAppProviderService;
  let mockRecipientResolver: {
    resolvePhoneNumbers: jest.Mock;
    resolveEmails: jest.Mock;
  };
  let whatsAppAdapter: IWhatsAppAdapter;

  const mockContextualLogger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
  };

  const mockLogger = {
    forContext: jest.fn().mockReturnValue(mockContextualLogger),
  };

  const mockWhatsAppAdapter = {
    send: jest.fn(),
    getStatus: jest.fn(),
  };

  const mockDeliveryRetryService = {
    hasActiveTracker: jest.fn(),
    recordAcceptedSend: jest.fn(),
    recordRetryableSendFailure: jest.fn(),
  };

  beforeEach(async () => {
    mockRecipientResolver = {
      resolvePhoneNumbers: jest.fn(),
      resolveEmails: jest.fn(),
    };
    mockWhatsAppAdapter.send.mockResolvedValue({
      messageId: 'wamid.test',
      status: 'accepted',
      final: false,
    });
    mockDeliveryRetryService.hasActiveTracker.mockResolvedValue(false);
    mockDeliveryRetryService.recordAcceptedSend.mockResolvedValue(undefined);
    mockDeliveryRetryService.recordRetryableSendFailure.mockResolvedValue(
      false,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsAppProviderService,
        { provide: LoggerService, useValue: mockLogger },
        {
          provide: NotificationRecipientResolverService,
          useValue: mockRecipientResolver,
        },
        { provide: WHATSAPP_ADAPTER_TOKEN, useValue: mockWhatsAppAdapter },
        {
          provide: WhatsAppDeliveryRetryService,
          useValue: mockDeliveryRetryService,
        },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get<WhatsAppProviderService>(WhatsAppProviderService);
    whatsAppAdapter = module.get<IWhatsAppAdapter>(WHATSAPP_ADAPTER_TOKEN);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('send', () => {
    it('should return early if no userIds are provided', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: [],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
      };

      await service.send(dto);

      expect(mockRecipientResolver.resolvePhoneNumbers).not.toHaveBeenCalled();
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });

    it('should return early if notification type has no WhatsApp template mapped', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.IDENTITY_REMOVED,
        category: NotificationCategory.SECURITY,
      };

      await service.send(dto);

      expect(mockRecipientResolver.resolvePhoneNumbers).not.toHaveBeenCalled();
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });

    it('should return early if no phone numbers can be resolved', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map(),
      );

      await service.send(dto);

      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });

    it('should resolve phone contact from recipientResolver and send via adapter', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
        payload: {
          matchId: 'match-123',
        },
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
              firstName: 'TestUser',
            },
          ],
        ]),
      );

      mockWhatsAppAdapter.send.mockResolvedValueOnce(undefined);

      await service.send(dto);

      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith({
        to: '919876543210',
        template: 'breathaway_new_match_v2',
        language: 'en',
        params: {
          matchId: 'match-123',
          buttonUrlVariable: 'matches',
        },
      });
    });

    it('should send welcome notification template for WELCOME type', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.WELCOME,
        category: NotificationCategory.SYSTEM,
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
              firstName: 'TestUser',
            },
          ],
        ]),
      );

      mockWhatsAppAdapter.send.mockResolvedValueOnce(undefined);

      await service.send(dto);

      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith({
        to: '919876543210',
        template: 'breathaway_new_user_login',
        language: 'en',
        params: undefined,
      });
    });

    it('should dispatch concurrently for multiple userIds', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1', 'user-2'],
        type: NotificationType.WELCOME,
        category: NotificationCategory.SYSTEM,
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
            },
          ],
          [
            'user-2',
            {
              userId: 'user-2',
              phoneDigits: '919876543211',
              e164Formatted: '+919876543211',
            },
          ],
        ]),
      );

      mockWhatsAppAdapter.send
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);

      await service.send(dto);

      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(2);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: '919876543210' }),
      );
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: '919876543211' }),
      );
    });

    it('should suppress duplicate match notifications for the same match and user', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
        payload: {
          matchId: 'match-dup-1',
        },
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
            },
          ],
        ]),
      );
      mockWhatsAppAdapter.send.mockResolvedValue({
        messageId: 'wamid.match1',
        status: 'accepted',
        final: false,
      });

      // First dispatch: should send
      await service.send(dto);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);

      // Second dispatch with same matchId and userId: should be suppressed
      await service.send(dto);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
    });

    it('should catch adapter errors and not throw to the caller', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
        payload: {
          matchId: 'match-err-1',
        },
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
            },
          ],
        ]),
      );
      mockWhatsAppAdapter.send.mockRejectedValueOnce(
        new Error('LiteApp server error'),
      );

      // Should complete without throwing
      await expect(service.send(dto)).resolves.not.toThrow();
      expect(mockContextualLogger.error).toHaveBeenCalledWith(
        'Failed to send WhatsApp notification to recipient',
        expect.objectContaining({
          userId: 'user-1',
          template: 'breathaway_new_match_v2',
        }),
      );
    });

    it('should suppress non-matchId notification in send() when an active tracker exists', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        type: NotificationType.WELCOME,
        category: NotificationCategory.SYSTEM,
      };

      mockRecipientResolver.resolvePhoneNumbers.mockResolvedValueOnce(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              phoneDigits: '919876543210',
              e164Formatted: '+919876543210',
            },
          ],
        ]),
      );
      mockDeliveryRetryService.hasActiveTracker.mockResolvedValueOnce(true);

      await service.send(dto);

      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });

    it('should prune in-memory cache when size limit is reached', async () => {
      const inMemoryMap = (
        service as unknown as { inMemorySentKeys: Map<string, number> }
      ).inMemorySentKeys;
      const oldTimestamp = DateUtil.now().getTime() - 25 * 60 * 60 * 1000; // 25 hours ago (expired)

      for (let i = 0; i < 5000; i++) {
        inMemoryMap.set(`key-expired-${i}`, oldTimestamp);
      }

      expect(inMemoryMap.size).toBe(5000);

      const isDup = await (
        service as unknown as {
          isDuplicateAndMark: (k: string) => Promise<boolean>;
        }
      ).isDuplicateAndMark('new-key');
      expect(isDup).toBe(false);
      expect(inMemoryMap.size).toBe(1);
      expect(inMemoryMap.has('new-key')).toBe(true);
    });

    it('should preserve multi-day TTL entries during in-memory cache pruning if not expired', async () => {
      const inMemoryMap = (
        service as unknown as { inMemorySentKeys: Map<string, number> }
      ).inMemorySentKeys;
      const now = DateUtil.now().getTime();
      const expiredTimestamp = now - 1000; // expired
      const multiDayFutureTimestamp = now + 6 * 24 * 60 * 60 * 1000; // 6 days left (7-day buffer)

      // 1 multi-day entry that is NOT expired
      inMemoryMap.set('multi-day-key', multiDayFutureTimestamp);

      // 4999 expired entries to reach MAX_IN_MEMORY_KEYS (5000)
      for (let i = 0; i < 4999; i++) {
        inMemoryMap.set(`key-expired-${i}`, expiredTimestamp);
      }

      expect(inMemoryMap.size).toBe(5000);

      // Adding a new key triggers pruneInMemoryCache
      const isDup = await (
        service as unknown as {
          isDuplicateAndMark: (k: string) => Promise<boolean>;
        }
      ).isDuplicateAndMark('another-key');

      expect(isDup).toBe(false);
      // The 4999 expired entries were pruned, multi-day entry and new entry are preserved
      expect(inMemoryMap.size).toBe(2);
      expect(inMemoryMap.has('multi-day-key')).toBe(true);
      expect(inMemoryMap.has('another-key')).toBe(true);
    });
  });

  describe('releaseDuplicateKey', () => {
    it('should delete key from in-memory map and call redisService.del when Redis is configured', async () => {
      const mockRedis = {
        isConfigured: true,
        del: jest.fn().mockResolvedValue(1),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          WhatsAppProviderService,
          { provide: LoggerService, useValue: mockLogger },
          {
            provide: NotificationRecipientResolverService,
            useValue: mockRecipientResolver,
          },
          { provide: WHATSAPP_ADAPTER_TOKEN, useValue: mockWhatsAppAdapter },
          {
            provide: WhatsAppDeliveryRetryService,
            useValue: mockDeliveryRetryService,
          },
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          { provide: RedisService, useValue: mockRedis },
        ],
      }).compile();

      const serviceWithRedis = module.get<WhatsAppProviderService>(
        WhatsAppProviderService,
      );

      const inMemoryMap = (
        serviceWithRedis as unknown as {
          inMemorySentKeys: Map<string, number>;
        }
      ).inMemorySentKeys;
      inMemoryMap.set('cooldown-key', DateUtil.now().getTime() + 100000);

      await serviceWithRedis.releaseDuplicateKey('cooldown-key');

      expect(mockRedis.del).toHaveBeenCalledWith('cooldown-key');
      expect(inMemoryMap.has('cooldown-key')).toBe(false);
    });
  });

  describe('sendDirectPhone', () => {
    it('should return false if phone number is empty', async () => {
      const result = await service.sendDirectPhone({
        to: '',
        type: NotificationType.LIKE_SENT,
      });

      expect(result).toBe(false);
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
      expect(mockContextualLogger.warn).toHaveBeenCalledWith(
        'Cannot send direct WhatsApp message: phone number is empty',
        expect.anything(),
      );
    });

    it('should return false if template is not mapped or configured', async () => {
      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.IDENTITY_REMOVED,
      });

      expect(result).toBe(false);
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });

    it('should dispatch WhatsApp notification directly to phone number with parameters', async () => {
      mockWhatsAppAdapter.send.mockResolvedValueOnce({
        messageId: 'wamid.direct1',
        status: 'accepted',
        final: false,
      });

      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        params: { name: 'Anamika' },
        userId: 'user-target-1',
        referenceType: 'LIKE',
        referenceId: 'like-1',
      });

      expect(result).toBe(true);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith({
        to: '919876543210',
        template: 'breathaway_someone_liked_you_v3',
        language: 'en',
        params: { variables: ['Anamika'] },
      });
      expect(mockDeliveryRetryService.recordAcceptedSend).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '919876543210',
          notificationType: NotificationType.LIKE_RECEIVED,
          messageId: 'wamid.direct1',
          userId: 'user-target-1',
          referenceType: 'LIKE',
          referenceId: 'like-1',
        }),
      );
    });

    it('should default recipient placeholder to "there" when name is omitted in LIKE_RECEIVED', async () => {
      mockWhatsAppAdapter.send.mockResolvedValueOnce({
        messageId: 'wamid.direct2',
        status: 'accepted',
        final: false,
      });

      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
      });

      expect(result).toBe(true);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledWith({
        to: '919876543210',
        template: 'breathaway_someone_liked_you_v3',
        language: 'en',
        params: { variables: ['there'] },
      });
    });

    it('should suppress direct message when dedupKey is active in cooldown buffer', async () => {
      mockWhatsAppAdapter.send.mockResolvedValue({
        messageId: 'wamid.buf1',
        status: 'accepted',
        final: false,
      });

      const firstSend = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        params: { name: 'Anamika' },
        dedupKey: 'whatsapp:like_buffer:hash123',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(firstSend).toBe(true);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);

      // Second like within buffer window
      const secondSend = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        params: { name: 'Anamika' },
        dedupKey: 'whatsapp:like_buffer:hash123',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(secondSend).toBe(false);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1); // not called again
      expect(mockContextualLogger.log).toHaveBeenCalledWith(
        'Direct WhatsApp notification suppressed due to active deduplication / cooldown buffer',
        expect.anything(),
      );
    });

    it('should release dedupKey and return false when adapter throws an error', async () => {
      mockWhatsAppAdapter.send.mockRejectedValueOnce(
        new Error('Network error on LiteApp'),
      );

      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        dedupKey: 'whatsapp:like_buffer:hash_fail',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(result).toBe(false);
      expect(mockContextualLogger.error).toHaveBeenCalledWith(
        'Failed to send direct WhatsApp notification',
        expect.anything(),
      );

      // Since dedupKey was released, the subsequent attempt can try again
      mockWhatsAppAdapter.send.mockResolvedValueOnce({
        messageId: 'wamid.retry1',
        status: 'accepted',
        final: false,
      });
      const retryResult = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        dedupKey: 'whatsapp:like_buffer:hash_fail',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(retryResult).toBe(true);
    });

    it('should keep dedupKey and queue retry when adapter throws retryable WhatsAppSendError', async () => {
      mockWhatsAppAdapter.send.mockRejectedValueOnce(
        new WhatsAppSendError('Rate limited', {
          retryKind: 'RATE_LIMIT',
          httpStatus: 429,
          errorCode: '429',
          errorMessage: 'Too many requests',
        }),
      );
      mockDeliveryRetryService.recordRetryableSendFailure.mockResolvedValueOnce(
        true,
      );

      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        dedupKey: 'whatsapp:like_buffer:hash_429',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(result).toBe(false);
      expect(
        mockDeliveryRetryService.recordRetryableSendFailure,
      ).toHaveBeenCalledTimes(1);

      // dedupKey remains active so another immediate attempt is suppressed
      const secondAttempt = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
        dedupKey: 'whatsapp:like_buffer:hash_429',
        dedupTtlSeconds: 7 * 86400,
      });

      expect(secondAttempt).toBe(false);
      expect(mockWhatsAppAdapter.send).toHaveBeenCalledTimes(1);
    });

    it('should suppress direct message when an active delivery tracker already exists', async () => {
      mockDeliveryRetryService.hasActiveTracker.mockResolvedValueOnce(true);

      const result = await service.sendDirectPhone({
        to: '919876543210',
        type: NotificationType.LIKE_RECEIVED,
      });

      expect(result).toBe(false);
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });
  });
});
