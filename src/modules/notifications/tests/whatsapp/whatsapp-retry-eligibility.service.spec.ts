import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  IdentityType,
  LikeStatus,
  MatchStatus,
  WhatsAppDeliveryStatus,
  type WhatsAppDeliveryTracker,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';

import { NotificationType } from '../../enums/notification-type.enum';
import { WhatsAppRetryEligibilityService } from '../../whatsapp/whatsapp-retry-eligibility.service';

describe('WhatsAppRetryEligibilityService', () => {
  let service: WhatsAppRetryEligibilityService;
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
    paramsEncrypted: null,
    dedupKey: null,
    referenceType: 'LIKE',
    referenceId: 'like-1',
    status: WhatsAppDeliveryStatus.PENDING_RETRY,
    providerMessageId: null,
    lastSentAt: null,
    statusCheckCount: 0,
    retryCount: 0,
    transientRetryUsed: false,
    nextActionAt: new Date('2026-12-08T12:00:00.000Z'),
    lockedAt: null,
    lastErrorCode: '131049',
    lastErrorMessage: 'Marketing cap',
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    updatedAt: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  });

  beforeEach(async () => {
    prisma = createPrismaMock();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsAppRetryEligibilityService,
        { provide: LoggerService, useValue: mockLogger },
        { provide: PrismaService, useValue: prisma },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get<WhatsAppRetryEligibilityService>(
      WhatsAppRetryEligibilityService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return false when registered user opted out of WhatsApp or was soft-deleted', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: false },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.isRetryStillRelevant(buildTracker(), new Date()),
    ).resolves.toBe(false);

    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: new Date('2026-12-08T11:00:00.000Z'),
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.isRetryStillRelevant(buildTracker(), new Date()),
    ).resolves.toBe(false);
  });

  it('should resolve unregistered phone recipient via Identity when user registers later', async () => {
    const unregisteredTracker = buildTracker({ userId: null });
    prisma.identity.findFirst.mockResolvedValueOnce({
      userId: 'claimed-user-1',
      user: {
        deletedAt: null,
        notificationPreference: { whatsappEnabled: false },
      },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.isRetryStillRelevant(unregisteredTracker, new Date()),
    ).resolves.toBe(false);
    expect(prisma.identity.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ type: IdentityType.PHONE }),
      }),
    );
  });

  it('should return false when a newer superseding tracker exists', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce({
      id: 'tracker-newer',
    } as never);

    await expect(
      service.isRetryStillRelevant(buildTracker(), new Date()),
    ).resolves.toBe(false);
  });

  it('should return false when LIKE is withdrawn or recipient opened app after send', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);
    prisma.like.findUnique.mockResolvedValueOnce({
      status: LikeStatus.WITHDRAWN,
      deletedAt: null,
      expiresAt: null,
    } as never);
    prisma.userSession.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.isRetryStillRelevant(buildTracker(), new Date()),
    ).resolves.toBe(false);

    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);
    prisma.like.findUnique.mockResolvedValueOnce({
      status: LikeStatus.PENDING,
      deletedAt: null,
      expiresAt: null,
    } as never);
    prisma.userSession.findFirst.mockResolvedValueOnce({
      id: 'session-active',
    } as never);

    await expect(
      service.isRetryStillRelevant(buildTracker(), new Date()),
    ).resolves.toBe(false);
  });

  it('should return false when MATCH is unmatched or already acknowledged by recipient', async () => {
    const matchTracker = buildTracker({
      notificationType: NotificationType.NEW_MATCH,
      referenceType: 'MATCH',
      referenceId: 'match-1',
    });

    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);
    prisma.match.findUnique.mockResolvedValueOnce({
      status: MatchStatus.ACTIVE,
      deletedAt: null,
      userOneId: 'user-1',
      userTwoId: 'user-2',
      userOneAcknowledgedAt: new Date('2026-12-08T11:30:00.000Z'),
      userTwoAcknowledgedAt: null,
    } as never);

    await expect(
      service.isRetryStillRelevant(matchTracker, new Date()),
    ).resolves.toBe(false);
  });

  it('should return true when all consent, staleness, and entity checks pass', async () => {
    prisma.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      notificationPreference: { whatsappEnabled: true },
    } as never);
    prisma.whatsAppDeliveryTracker.findFirst.mockResolvedValueOnce(null);
    prisma.like.findUnique.mockResolvedValueOnce({
      status: LikeStatus.PENDING,
      deletedAt: null,
      expiresAt: new Date('2026-12-20T00:00:00.000Z'),
    } as never);
    prisma.userSession.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.isRetryStillRelevant(
        buildTracker(),
        new Date('2026-12-08T12:00:00.000Z'),
      ),
    ).resolves.toBe(true);
  });
});
