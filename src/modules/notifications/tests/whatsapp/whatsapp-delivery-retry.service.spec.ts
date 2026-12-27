import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  WhatsAppDeliveryStatus,
  type WhatsAppDeliveryTracker,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';

import { NotificationType } from '../../enums/notification-type.enum';
import { WHATSAPP_ADAPTER_TOKEN } from '../../whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppDeliveryRetryService } from '../../whatsapp/whatsapp-delivery-retry.service';
import { WhatsAppSendError } from '../../whatsapp/whatsapp-delivery.errors';
import { WhatsAppRetryEligibilityService } from '../../whatsapp/whatsapp-retry-eligibility.service';

describe('WhatsAppDeliveryRetryService', () => {
  let service: WhatsAppDeliveryRetryService;
  let prisma: MockPrismaService;

  const mockLogger = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    }),
  };

  const mockWhatsAppAdapter = {
    send: jest.fn(),
    getStatus: jest.fn(),
  };

  const mockIdentityCryptoService = {
    encryptText: jest.fn(),
    decryptText: jest.fn(),
    computeHash: jest.fn(),
  };

  const mockEligibilityService = {
    isRetryStillRelevant: jest.fn(),
  };

  const baseConfig: Record<string, unknown> = {
    WHATSAPP_RETRY_ENABLED: true,
    WHATSAPP_RETRY_DELAYS_HOURS: '1,2,4,8,12',
    WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES: 5,
    WHATSAPP_STATUS_MAX_AGE_HOURS: 24,
    WHATSAPP_RETRY_BATCH_SIZE: 50,
    WHATSAPP_RETRY_CONCURRENCY: 3,
  };

  const buildTracker = (
    overrides: Partial<WhatsAppDeliveryTracker> = {},
  ): WhatsAppDeliveryTracker => ({
    id: 'tracker-1',
    userId: 'user-1',
    recipientPhoneEncrypted: 'enc:v1:phone',
    recipientPhoneHash: Buffer.from('phone-hash-32-bytes-mock-value!!'),
    notificationType: NotificationType.LIKE_RECEIVED,
    template: 'breathaway_someone_liked_you_v3',
    language: 'en',
    paramsEncrypted: 'enc:v1:params',
    dedupKey: 'whatsapp:like_buffer:hash1',
    referenceType: 'LIKE',
    referenceId: 'like-1',
    status: WhatsAppDeliveryStatus.AWAITING_STATUS,
    providerMessageId: 'wamid.123==',
    lastSentAt: new Date('2026-12-08T10:00:00.000Z'),
    statusCheckCount: 0,
    retryCount: 0,
    transientRetryUsed: false,
    nextActionAt: new Date('2026-12-08T10:01:00.000Z'),
    lockedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    updatedAt: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  });

  beforeEach(async () => {
    prisma = createPrismaMock();
    prisma.$transaction.mockImplementation(async (callback: unknown) => {
      if (typeof callback === 'function') {
        return (callback as (tx: MockPrismaService) => Promise<unknown>)(
          prisma,
        );
      }
      return [];
    });

    mockIdentityCryptoService.encryptText.mockImplementation(
      async (val: string) => `enc:v1:${val}`,
    );
    mockIdentityCryptoService.decryptText.mockImplementation(
      async (val: string) => val.replace(/^enc:v1:/, ''),
    );
    mockIdentityCryptoService.computeHash.mockResolvedValue(
      Buffer.from('phone-hash-32-bytes-mock-value!!'),
    );
    mockEligibilityService.isRetryStillRelevant.mockResolvedValue(true);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsAppDeliveryRetryService,
        { provide: LoggerService, useValue: mockLogger },
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultVal?: unknown) =>
              key in baseConfig ? baseConfig[key] : defaultVal,
            ),
          },
        },
        {
          provide: IdentityCryptoService,
          useValue: mockIdentityCryptoService,
        },
        {
          provide: WhatsAppRetryEligibilityService,
          useValue: mockEligibilityService,
        },
        { provide: WHATSAPP_ADAPTER_TOKEN, useValue: mockWhatsAppAdapter },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get<WhatsAppDeliveryRetryService>(
      WhatsAppDeliveryRetryService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('recordAcceptedSend & recordRetryableSendFailure', () => {
    it('should encrypt phone and params and create an AWAITING_STATUS tracker', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-08T10:00:00.000Z'));

      await service.recordAcceptedSend({
        to: '919876543210',
        notificationType: NotificationType.LIKE_RECEIVED,
        template: 'breathaway_someone_liked_you_v3',
        language: 'en',
        params: { variables: ['Priya'] },
        messageId: 'wamid.accepted',
        userId: 'user-1',
        referenceType: 'LIKE',
        referenceId: 'like-1',
      });

      expect(prisma.whatsAppDeliveryTracker.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          recipientPhoneEncrypted: 'enc:v1:919876543210',
          paramsEncrypted: 'enc:v1:{"variables":["Priya"]}',
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          providerMessageId: 'wamid.accepted',
          nextActionAt: new Date('2026-12-08T10:01:00.000Z'),
        }),
      });
    });

    it('should queue transient Meta send error (+5m) and 429 (+1h) as PENDING_RETRY while redacting phone digits in error message', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-08T10:00:00.000Z'));

      const queuedMeta = await service.recordRetryableSendFailure({
        to: '919876543210',
        notificationType: NotificationType.NEW_MATCH,
        template: 'breathaway_new_match_v2',
        error: new WhatsAppSendError('Meta transient for +919876543210', {
          retryKind: 'TRANSIENT_META',
          httpStatus: 500,
          errorCode: '131000',
          errorMessage: 'Something went wrong',
        }),
      });

      expect(queuedMeta).toBe(true);
      expect(prisma.whatsAppDeliveryTracker.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.PENDING_RETRY,
          transientRetryUsed: true,
          lastErrorCode: '131000',
          lastErrorMessage: 'Meta transient for ***',
          nextActionAt: new Date('2026-12-08T10:05:00.000Z'),
        }),
      });

      const queuedRateLimit = await service.recordRetryableSendFailure({
        to: '919876543210',
        notificationType: NotificationType.NEW_MATCH,
        template: 'breathaway_new_match_v2',
        error: new WhatsAppSendError('429', {
          retryKind: 'RATE_LIMIT',
          httpStatus: 429,
          errorCode: '429',
          errorMessage: 'Rate limited',
        }),
      });

      expect(queuedRateLimit).toBe(true);
      expect(prisma.whatsAppDeliveryTracker.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.PENDING_RETRY,
          transientRetryUsed: false,
          lastErrorCode: '429',
          nextActionAt: new Date('2026-12-08T11:00:00.000Z'),
        }),
      });
    });
  });

  describe('processDueDeliveries — claiming & status checks', () => {
    it('should claim rows with 2-minute hourly cron alignment grace window', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      jest.useFakeTimers().setSystemTime(now);
      prisma.whatsAppDeliveryTracker.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 });
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([]);

      await service.processDueDeliveries();

      expect(prisma.whatsAppDeliveryTracker.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            nextActionAt: { lte: new Date('2026-12-08T12:02:00.000Z') },
          }),
        }),
      );
    });

    it('should delete tracker immediately when status is delivered or read', async () => {
      prisma.whatsAppDeliveryTracker.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      const tracker = buildTracker();
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockWhatsAppAdapter.getStatus.mockResolvedValueOnce({
        outcome: 'delivered',
        messageId: 'wamid.123==',
        status: 'delivered',
      });

      const summary = await service.processDueDeliveries();

      expect(summary).toMatchObject({ claimed: 1, delivered: 1 });
      expect(prisma.whatsAppDeliveryTracker.deleteMany).toHaveBeenCalledWith({
        where: { id: tracker.id },
      });
    });

    it('should schedule exponential backoff (1h, 2h, 4h, 8h, 12h) on 131049 and mark EXHAUSTED after 5 retries', async () => {
      const now = new Date('2026-12-08T10:01:00.000Z');
      jest.useFakeTimers().setSystemTime(now);

      const expectedHours = [1, 2, 4, 8, 12];
      for (
        let retryCount = 0;
        retryCount < expectedHours.length;
        retryCount++
      ) {
        prisma.whatsAppDeliveryTracker.updateMany
          .mockReset()
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 1 });

        const tracker = buildTracker({ retryCount });
        prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([
          tracker,
        ]);
        mockWhatsAppAdapter.getStatus.mockResolvedValueOnce({
          outcome: 'failed',
          messageId: 'wamid.123==',
          status: 'failed',
          errorCode: 131049,
          errorTitle: 'Marketing cap',
          retryable: true,
        });

        const summary = await service.processDueDeliveries();
        expect(summary.scheduledRetry).toBe(1);
        expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenLastCalledWith({
          where: { id: tracker.id },
          data: expect.objectContaining({
            status: WhatsAppDeliveryStatus.PENDING_RETRY,
            providerMessageId: null,
            lastErrorCode: '131049',
            nextActionAt: new Date(
              now.getTime() + expectedHours[retryCount] * 60 * 60 * 1000,
            ),
          }),
        });
      }

      // 6th failure (retryCount === 5) -> EXHAUSTED
      prisma.whatsAppDeliveryTracker.updateMany
        .mockReset()
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      const exhaustedTracker = buildTracker({ retryCount: 5 });
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([
        exhaustedTracker,
      ]);
      mockWhatsAppAdapter.getStatus.mockResolvedValueOnce({
        outcome: 'failed',
        messageId: 'wamid.123==',
        status: 'failed',
        errorCode: 131049,
        errorTitle: 'Marketing cap',
        retryable: true,
      });

      const exhaustedSummary = await service.processDueDeliveries();
      expect(exhaustedSummary.exhausted).toBe(1);
      expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenLastCalledWith({
        where: { id: exhaustedTracker.id },
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.EXHAUSTED,
          lastErrorCode: '131049',
        }),
      });
    });

    it('should follow 10m -> 1h check cadence for pending status and mark EXHAUSTED after 24h', async () => {
      const sentAt = new Date('2026-12-08T10:00:00.000Z');
      jest.useFakeTimers().setSystemTime(new Date('2026-12-08T10:01:00.000Z'));

      prisma.whatsAppDeliveryTracker.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      const tracker = buildTracker({ lastSentAt: sentAt, statusCheckCount: 0 });
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockWhatsAppAdapter.getStatus.mockResolvedValueOnce({
        outcome: 'pending',
        messageId: 'wamid.123==',
        status: 'sent',
      });

      const firstPoll = await service.processDueDeliveries();
      expect(firstPoll.pendingStatus).toBe(1);
      expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenLastCalledWith({
        where: { id: tracker.id },
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          statusCheckCount: 1,
          nextActionAt: new Date('2026-12-08T10:11:00.000Z'),
        }),
      });

      // Past 24h cutoff -> EXHAUSTED without resending
      jest.useFakeTimers().setSystemTime(new Date('2026-12-09T10:05:00.000Z'));
      prisma.whatsAppDeliveryTracker.updateMany
        .mockReset()
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([
        buildTracker({ lastSentAt: sentAt, statusCheckCount: 24 }),
      ]);
      mockWhatsAppAdapter.getStatus.mockResolvedValueOnce({
        outcome: 'pending',
        messageId: 'wamid.123==',
        status: 'sent',
      });

      const timedOut = await service.processDueDeliveries();
      expect(timedOut.exhausted).toBe(1);
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
    });
  });

  describe('processDueDeliveries — pending retries', () => {
    beforeEach(() => {
      prisma.whatsAppDeliveryTracker.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
    });

    it('should drop stale retry when eligibility service returns false', async () => {
      const tracker = buildTracker({
        status: WhatsAppDeliveryStatus.PENDING_RETRY,
        providerMessageId: null,
        lastSentAt: null,
      });
      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockEligibilityService.isRetryStillRelevant.mockResolvedValueOnce(false);

      const summary = await service.processDueDeliveries();
      expect(summary.skippedStale).toBe(1);
      expect(mockWhatsAppAdapter.send).not.toHaveBeenCalled();
      expect(prisma.whatsAppDeliveryTracker.deleteMany).toHaveBeenCalledWith({
        where: { id: tracker.id },
      });
    });

    it('should resend eligible PENDING_RETRY message and move back to AWAITING_STATUS with new messageId', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      jest.useFakeTimers().setSystemTime(now);

      const tracker = buildTracker({
        status: WhatsAppDeliveryStatus.PENDING_RETRY,
        providerMessageId: null,
        lastSentAt: null,
        retryCount: 1,
        recipientPhoneEncrypted: 'enc:v1:919876543210',
        paramsEncrypted: 'enc:v1:{"variables":["Priya"]}',
        lastErrorCode: '131049',
      });

      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockWhatsAppAdapter.send.mockResolvedValueOnce({
        messageId: 'wamid.retry-new==',
        status: 'accepted',
        final: false,
      });

      const summary = await service.processDueDeliveries();

      expect(summary.resent).toBe(1);
      expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenCalledWith({
        where: { id: tracker.id },
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          providerMessageId: 'wamid.retry-new==',
          retryCount: 2,
          statusCheckCount: 0,
          nextActionAt: new Date('2026-12-08T12:01:00.000Z'),
        }),
      });
    });

    it('should not double-count retryCount when a transient Meta retry (even at retryCount > 0) succeeds', async () => {
      const now = new Date('2026-12-08T12:05:00.000Z');
      jest.useFakeTimers().setSystemTime(now);

      const tracker = buildTracker({
        status: WhatsAppDeliveryStatus.PENDING_RETRY,
        providerMessageId: null,
        lastSentAt: null,
        retryCount: 2,
        transientRetryUsed: true,
        lastErrorCode: '131000',
        recipientPhoneEncrypted: 'enc:v1:919876543210',
        paramsEncrypted: null,
      });

      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockWhatsAppAdapter.send.mockResolvedValueOnce({
        messageId: 'wamid.transient-ok',
        status: 'accepted',
        final: false,
      });

      await service.processDueDeliveries();

      expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenCalledWith({
        where: { id: tracker.id },
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          retryCount: 2,
        }),
      });
    });

    it('should advance retryCount and schedule next backoff index (nextRetryCount) when retry hits 429', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      jest.useFakeTimers().setSystemTime(now);

      const tracker = buildTracker({
        status: WhatsAppDeliveryStatus.PENDING_RETRY,
        providerMessageId: null,
        lastSentAt: null,
        retryCount: 1, // Retry #2 fails with 429 -> nextRetryCount = 2 -> delayHours[2] = 4h
        recipientPhoneEncrypted: 'enc:v1:919876543210',
        paramsEncrypted: null,
      });

      prisma.whatsAppDeliveryTracker.findMany.mockResolvedValueOnce([tracker]);
      mockWhatsAppAdapter.send.mockRejectedValueOnce(
        new WhatsAppSendError('429', {
          retryKind: 'RATE_LIMIT',
          httpStatus: 429,
          errorCode: '429',
          errorMessage: 'Too many requests',
        }),
      );

      const summary = await service.processDueDeliveries();

      expect(summary.scheduledRetry).toBe(1);
      expect(prisma.whatsAppDeliveryTracker.update).toHaveBeenCalledWith({
        where: { id: tracker.id },
        data: expect.objectContaining({
          status: WhatsAppDeliveryStatus.PENDING_RETRY,
          retryCount: 2,
          nextActionAt: new Date('2026-12-08T16:00:00.000Z'),
        }),
      });
    });
  });

  describe('processDueDeliveries — EXHAUSTED retention & batch alerting', () => {
    beforeEach(() => {
      (
        prisma.whatsAppDeliveryTracker.updateMany as jest.Mock
      ).mockResolvedValue({ count: 0 });
      (prisma.whatsAppDeliveryTracker.findMany as jest.Mock).mockResolvedValue(
        [],
      );
    });

    it('purges EXHAUSTED trackers older than retention window without blocking processing', async () => {
      (
        prisma.whatsAppDeliveryTracker.deleteMany as jest.Mock
      ).mockResolvedValue({ count: 4 });

      const summary = await service.processDueDeliveries();

      expect(summary.claimed).toBe(0);
      expect(prisma.whatsAppDeliveryTracker.deleteMany).toHaveBeenCalledWith({
        where: {
          status: WhatsAppDeliveryStatus.EXHAUSTED,
          updatedAt: { lt: expect.any(Date) },
        },
      });
    });

    it('continues processing even if EXHAUSTED cleanup throws', async () => {
      (
        prisma.whatsAppDeliveryTracker.deleteMany as jest.Mock
      ).mockRejectedValue(new Error('Transient DB error'));

      const summary = await service.processDueDeliveries();

      expect(summary.claimed).toBe(0);
    });
  });

  describe('hasActiveTracker', () => {
    it('returns false without querying DB when retry tracking is disabled', async () => {
      // Arrange
      const disabledModule = await Test.createTestingModule({
        providers: [
          WhatsAppDeliveryRetryService,
          { provide: LoggerService, useValue: mockLogger },
          { provide: PrismaService, useValue: prisma },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string, defaultVal?: unknown) =>
                key === 'WHATSAPP_RETRY_ENABLED' ? false : defaultVal,
              ),
            },
          },
          {
            provide: IdentityCryptoService,
            useValue: mockIdentityCryptoService,
          },
          {
            provide: WhatsAppRetryEligibilityService,
            useValue: mockEligibilityService,
          },
          { provide: WHATSAPP_ADAPTER_TOKEN, useValue: mockWhatsAppAdapter },
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        ],
      }).compile();
      const disabledService = disabledModule.get(WhatsAppDeliveryRetryService);

      // Act
      const result = await disabledService.hasActiveTracker(
        '919876543210',
        NotificationType.LIKE_RECEIVED,
      );

      // Assert
      expect(result).toBe(false);
      expect(mockIdentityCryptoService.computeHash).not.toHaveBeenCalled();
      expect(prisma.whatsAppDeliveryTracker.findFirst).not.toHaveBeenCalled();
    });

    it('returns false without querying DB when recipient is empty', async () => {
      // Act
      const result = await service.hasActiveTracker(
        '',
        NotificationType.LIKE_RECEIVED,
      );

      // Assert
      expect(result).toBe(false);
      expect(prisma.whatsAppDeliveryTracker.findFirst).not.toHaveBeenCalled();
    });

    it('returns true when an active tracker row exists for recipient and notification type', async () => {
      // Arrange
      (
        prisma.whatsAppDeliveryTracker.findFirst as jest.Mock
      ).mockResolvedValueOnce({ id: 'tracker-1' });

      // Act
      const result = await service.hasActiveTracker(
        '919876543210',
        NotificationType.LIKE_RECEIVED,
      );

      // Assert
      expect(result).toBe(true);
      expect(mockIdentityCryptoService.computeHash).toHaveBeenCalledWith(
        '919876543210',
      );
      expect(prisma.whatsAppDeliveryTracker.findFirst).toHaveBeenCalledWith({
        where: {
          recipientPhoneHash: Buffer.from('phone-hash-32-bytes-mock-value!!'),
          notificationType: NotificationType.LIKE_RECEIVED,
          status: {
            in: [
              WhatsAppDeliveryStatus.AWAITING_STATUS,
              WhatsAppDeliveryStatus.PENDING_RETRY,
              WhatsAppDeliveryStatus.PROCESSING,
            ],
          },
        },
        select: { id: true },
      });
    });

    it('returns false when no active tracker row exists', async () => {
      // Arrange
      (
        prisma.whatsAppDeliveryTracker.findFirst as jest.Mock
      ).mockResolvedValueOnce(null);

      // Act
      const result = await service.hasActiveTracker(
        '919876543210',
        NotificationType.NEW_MATCH,
      );

      // Assert
      expect(result).toBe(false);
    });

    it('fails open returning false and logs a warning if database lookup throws', async () => {
      // Arrange
      (
        prisma.whatsAppDeliveryTracker.findFirst as jest.Mock
      ).mockRejectedValueOnce(new Error('Database timeout'));

      // Act
      const result = await service.hasActiveTracker(
        '919876543210',
        NotificationType.LIKE_RECEIVED,
      );

      // Assert
      expect(result).toBe(false);
      expect(
        mockLogger.forContext('WhatsAppDeliveryRetryService').warn,
      ).toHaveBeenCalledWith(
        'Failed to check active WhatsApp delivery tracker',
        expect.objectContaining({
          notificationType: NotificationType.LIKE_RECEIVED,
          step: 'check_active_tracker',
        }),
      );
    });
  });
});
