import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  AuthCredentialType,
  IdentityType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  UserStatus,
} from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { ClsService } from 'nestjs-cls';

import { SortOrder } from '@common/enums';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { BigQueryAuditService } from '@infrastructure/bigquery/bigquery-audit.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { ChatsService } from '@modules/chats/chats.service';
import { CreditsService } from '@modules/credits/credits.service';

import { UserTimelineResponseDto } from '../dto';
import { TimelineCategory, TimelineEventType } from '../enums';
import { UserTimelineService } from '../user-timeline.service';

describe('UserTimelineService', () => {
  let service: UserTimelineService;
  let prisma: MockPrismaService;
  let chatsService: { getChatTimelineMetadata: jest.Mock };
  let bigQueryAuditService: { queryUserAuditLogsWithStatus: jest.Mock };

  const userId = '01JQ8ZC5X9T7VBN3KDME4RGWFA';

  const baseUserRow = {
    id: userId,
    countryCode: 'IN',
    status: UserStatus.ACTIVE,
    suspendedUntil: null,
    bannedAt: null,
    statusReason: null,
    createdAt: new Date('2026-01-01T10:00:00.000Z'),
    deletedAt: null,
    profile: {
      id: 'prof-1',
      firstName: 'enc:v1:Aarav',
      lastName: 'enc:v1:Sharma',
      gender: null,
      createdAt: new Date('2026-01-01T10:05:00.000Z'),
      updatedAt: new Date('2026-01-01T10:05:00.000Z'),
    },
    identities: [
      {
        id: 'ident-phone',
        type: IdentityType.PHONE,
        publicValueHash: Uint8Array.from([1, 2, 3]),
        publicValueMasked: '+91••••3210',
        isVerified: true,
        verifiedAt: new Date('2026-01-01T10:00:00.000Z'),
        createdAt: new Date('2026-01-01T10:00:00.000Z'),
        deletedAt: null,
      },
    ],
    authCredentials: [
      {
        id: 'cred-1',
        type: AuthCredentialType.PHONE,
        valueHash: Uint8Array.from([1, 2, 3]),
        valueMasked: '+91••••3210',
        isPrimary: true,
        identityId: 'ident-phone',
        createdAt: new Date('2026-01-01T10:00:00.000Z'),
        deletedAt: null,
        identity: {
          publicValueCiphertext: Uint8Array.from([1]),
          publicValueIv: Uint8Array.from([2]),
          publicValueTag: Uint8Array.from([3]),
          publicValueWrappedKey: Uint8Array.from([4]),
          publicValueKeyId: 'key-1',
        },
      },
    ],
    subscriptions: [],
  };

  beforeEach(async () => {
    prisma = createPrismaMock();
    chatsService = {
      getChatTimelineMetadata: jest
        .fn()
        .mockResolvedValue({ rooms: [], status: 'ok' }),
    };
    bigQueryAuditService = {
      queryUserAuditLogsWithStatus: jest
        .fn()
        .mockResolvedValue({ rows: [], status: 'ok' }),
    };

    const mockIdentityCrypto = {
      decryptText: jest
        .fn()
        .mockImplementation((val: string) =>
          Promise.resolve(val.replace('enc:v1:', '')),
        ),
      decryptPublicValue: jest.fn().mockResolvedValue('919876543210'),
    };

    const mockCreditsService = {
      computeBalanceFromRows: jest.fn().mockReturnValue(9),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    // Default empty responses for Chunk 1-3 queries
    prisma.userLegalConsent.findMany.mockResolvedValue([]);
    prisma.device.findMany.mockResolvedValue([]);
    prisma.userSession.findMany.mockResolvedValue([]);
    prisma.consentLedger.findMany.mockResolvedValue([]);
    prisma.creditLedger.findMany.mockResolvedValue([]);
    prisma.paymentOrder.findMany.mockResolvedValue([]);
    prisma.userSubscription.findMany.mockResolvedValue([]);
    prisma.transaction.findMany.mockResolvedValue([]);
    prisma.like.findMany.mockResolvedValue([]);
    prisma.match.findMany.mockResolvedValue([]);
    prisma.block.findMany.mockResolvedValue([]);
    prisma.userReport.findMany.mockResolvedValue([]);
    prisma.whatsAppDeliveryTracker.findMany.mockResolvedValue([]);
    prisma.dsarExport.findMany.mockResolvedValue([]);
    prisma.notification.findMany.mockResolvedValue([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserTimelineService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdentityCryptoService, useValue: mockIdentityCrypto },
        { provide: CreditsService, useValue: mockCreditsService },
        { provide: ChatsService, useValue: chatsService },
        { provide: BigQueryAuditService, useValue: bigQueryAuditService },
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: ClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<UserTimelineService>(UserTimelineService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('throws NotFoundException when user does not exist', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(service.getUserTimeline(userId, {})).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws BadRequestException when from is after to', async () => {
    await expect(
      service.getUserTimeline(userId, {
        from: '2026-05-10',
        to: '2026-05-01',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns DESC sorted paginated timeline with summary, masked identities, and graceful degraded status', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...baseUserRow,
      deletedAt: new Date('2026-02-01T00:00:00.000Z'),
    } as never);
    chatsService.getChatTimelineMetadata.mockResolvedValue({
      rooms: [],
      status: 'unavailable',
    });
    bigQueryAuditService.queryUserAuditLogsWithStatus.mockResolvedValue({
      rows: [
        {
          message_id: 'bq-login-1',
          publish_time: '2026-01-10T12:00:00.000Z',
          data: {
            actionType: 'USER_LOGIN',
            userId,
            metadata: { authMethod: 'PHONE' },
          },
        },
      ],
      status: 'ok',
    });

    const result = await service.getUserTimeline(userId, {
      page: 1,
      limit: 2,
    });

    expect(result.userSummary.isDeleted).toBe(true);
    expect(result.userSummary.firstName).toBe('Aarav');
    expect(result.userSummary.phoneNumber).toBe('+919876543210');
    expect(result.userSummary.currentCreditBalance).toBe(9);
    expect(result.userSummary.linkedIdentities[0].maskedValue).toBe(
      '+91••••3210',
    );
    expect(result.sourcesStatus).toEqual({
      postgres: 'ok',
      supabase: 'unavailable',
      bigquery: 'ok',
    });
    expect(result.appliedFilters.sortOrder).toBe(SortOrder.DESC);
    expect(result.data).toHaveLength(2);
    // Latest event first (Account soft-deleted on 2026-02-01, then USER_LOGIN on 2026-01-10)
    expect(result.data[0].eventType).toBe(TimelineEventType.ACCOUNT_DELETED);
    expect(result.data[1].eventType).toBe(TimelineEventType.USER_LOGIN);
    expect(result.meta.hasNext).toBe(true);
    expect(result.meta.total).toBe(6);

    // Ensure class-transformer SerializeExpose preserves nested DTOs & metadata
    const serialized = plainToInstance(UserTimelineResponseDto, result, {
      excludeExtraneousValues: true,
    });
    expect(serialized.data[0].id).toBe(result.data[0].id);
    expect(serialized.userSummary.linkedIdentities[0].maskedValue).toBe(
      '+91••••3210',
    );
  });

  it('retains PaymentOrder created before `from` when child dispute event occurs inside [from, to] and highlights search matches', async () => {
    prisma.user.findUnique.mockResolvedValue(baseUserRow as never);
    prisma.paymentOrder.findMany.mockResolvedValue([
      {
        id: 'order-dec',
        planId: 'plan-1',
        plan: { id: 'plan-1', name: '10 Likes Pack', creditsGranted: 10 },
        amount: 29900,
        originalAmount: null,
        discountAmount: 0,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.DISPUTED,
        gatewayOrderId: 'order_dec_1',
        transactionId: 'tx-1',
        createdAt: new Date('2025-12-20T10:00:00.000Z'),
        updatedAt: new Date('2026-01-05T15:00:00.000Z'),
        refunds: [],
        disputes: [
          {
            id: 'disp-jan',
            gatewayDisputeId: 'disp_rzp_jan',
            disputeType: 'CHARGEBACK',
            status: 'OPEN',
            amount: 29900,
            feeAmount: 500,
            currency: 'INR',
            reason: 'unrecognized_charge',
            creditsRequested: 10,
            creditsRevoked: 10,
            likesVoidedCount: 1,
            accountHeld: true,
            openedAt: new Date('2026-01-05T15:00:00.000Z'),
            respondBy: null,
            closedAt: null,
            resolutionSource: 'WEBHOOK',
            resolvedBy: null,
          },
        ],
        events: [
          {
            id: 'ev-dec',
            eventType: PaymentOrderEventType.ORDER_CREATED,
            actorType: 'SYSTEM',
            actorId: null,
            previousStatus: null,
            newStatus: PaymentOrderStatus.PENDING,
            gatewayEventId: 'order_dec_1',
            amount: 29900,
            creditsDelta: null,
            metadata: null,
            occurredAt: new Date('2025-12-20T10:00:00.000Z'),
            createdAt: new Date('2025-12-20T10:00:00.000Z'),
            refundId: null,
            disputeId: null,
          },
          {
            id: 'ev-jan-disp',
            eventType: PaymentOrderEventType.DISPUTE_OPENED,
            actorType: 'WEBHOOK',
            actorId: null,
            previousStatus: PaymentOrderStatus.PAID,
            newStatus: PaymentOrderStatus.DISPUTED,
            gatewayEventId: 'disp_rzp_jan',
            amount: 29900,
            creditsDelta: null,
            metadata: null,
            occurredAt: new Date('2026-01-05T15:00:00.000Z'),
            createdAt: new Date('2026-01-05T15:00:00.000Z'),
            refundId: null,
            disputeId: 'disp-jan',
          },
        ],
      },
    ] as never);

    const result = await service.getUserTimeline(userId, {
      categories: [TimelineCategory.MONETIZATION],
      from: '2026-01-01',
      to: '2026-01-31',
      search: 'unrecognized_charge',
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].eventType).toBe(TimelineEventType.PAYMENT_ORDER);
    expect(result.data[0].children).toHaveLength(1);
    expect(result.data[0].children[0].eventType).toBe(
      TimelineEventType.DISPUTE_OPENED,
    );
    expect(result.data[0].matchedChildIds).toEqual([
      'pg:order-event:ev-jan-disp',
    ]);

    const serialized = plainToInstance(UserTimelineResponseDto, result, {
      excludeExtraneousValues: true,
    });
    expect(serialized.data[0].children[0].metadata).toMatchObject({
      disputeReason: 'unrecognized_charge',
    });
  });

  it('promotes matching child CHAT events when filtering specifically by CHAT category', async () => {
    prisma.user.findUnique.mockResolvedValue(baseUserRow as never);
    prisma.match.findMany.mockResolvedValue([
      {
        id: 'match-1',
        userOneId: userId,
        userTwoId: 'user-2',
        likeOneId: 'l1',
        likeTwoId: 'l2',
        intentOne: 'RELATIONSHIP',
        intentTwo: 'RELATIONSHIP',
        userOneAcknowledgedAt: null,
        userTwoAcknowledgedAt: null,
        status: 'ACTIVE',
        matchedAt: new Date('2026-01-03T10:00:00.000Z'),
        updatedAt: new Date('2026-01-03T10:00:00.000Z'),
        deletedAt: null,
      },
    ] as never);
    chatsService.getChatTimelineMetadata.mockResolvedValue({
      rooms: [
        {
          roomId: 'room-1',
          userOneId: userId,
          userTwoId: 'user-2',
          counterpartUserId: 'user-2',
          createdAt: '2026-01-03T10:01:00.000Z',
          updatedAt: '2026-01-03T10:05:00.000Z',
          firstMessageSentAt: '2026-01-03T10:02:00.000Z',
          firstMessageSentId: 'msg-1',
          firstMessageReceivedAt: null,
          firstMessageReceivedId: null,
          sentCount: 1,
          receivedCount: 0,
        },
      ],
      status: 'ok',
    });

    const result = await service.getUserTimeline(userId, {
      categories: [TimelineCategory.CHAT],
    });

    expect(result.data.map((d) => d.eventType)).toEqual([
      TimelineEventType.FIRST_MESSAGE_SENT,
      TimelineEventType.CHAT_ROOM_CREATED,
    ]);
  });

  it('excludes out-of-window child events when parent falls inside [from, to]', async () => {
    prisma.user.findUnique.mockResolvedValue(baseUserRow as never);
    prisma.match.findMany.mockResolvedValue([
      {
        id: 'match-window',
        userOneId: userId,
        userTwoId: 'user-2',
        likeOneId: 'l1',
        likeTwoId: 'l2',
        intentOne: 'RELATIONSHIP',
        intentTwo: 'RELATIONSHIP',
        userOneAcknowledgedAt: null,
        userTwoAcknowledgedAt: null,
        status: 'UNMATCHED',
        matchedAt: new Date('2026-01-05T10:00:00.000Z'),
        updatedAt: new Date('2026-01-25T10:00:00.000Z'),
        deletedAt: new Date('2026-01-25T10:00:00.000Z'),
      },
    ] as never);

    const result = await service.getUserTimeline(userId, {
      categories: [TimelineCategory.LIKES_AND_MATCHES],
      from: '2026-01-01',
      to: '2026-01-10',
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].eventType).toBe(TimelineEventType.MATCH_CREATED);
    expect(result.data[0].children).toEqual([]);
  });

  it('skips BigQuery entirely when filtering solely for COMMUNICATIONS', async () => {
    prisma.user.findUnique.mockResolvedValue(baseUserRow as never);

    await service.getUserTimeline(userId, {
      categories: [TimelineCategory.COMMUNICATIONS],
    });

    expect(
      bigQueryAuditService.queryUserAuditLogsWithStatus,
    ).not.toHaveBeenCalled();
  });
});
