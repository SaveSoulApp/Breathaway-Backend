import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  CreditSource,
  DisputeStatus,
  LikeStatus,
  MatchStatus,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  Prisma,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';
import { BlocksService } from '@modules/blocks/blocks.service';
import { CreditsService } from '@modules/credits/credits.service';
import { TransactionsService } from '@modules/transactions/transactions.service';

import { OrderNotFoundException } from '../application/exceptions';
import {
  PAYMENT_DISPUTE_RESOLVED_EVENT,
  PAYMENT_DISPUTED_EVENT,
  PAYMENT_REFUNDED_EVENT,
  PaymentDisputedEvent,
  PaymentDisputeResolvedEvent,
  PaymentRefundedEvent,
} from '../events';
import { PaymentLifecycleService } from '../payment-lifecycle.service';

describe('PaymentLifecycleService', () => {
  let service: PaymentLifecycleService;
  let prisma: MockPrismaService;
  let creditsServiceMock: jest.Mocked<
    Pick<
      CreditsService,
      'revokeCreditsForPaymentEvent' | 'restoreCreditsForDisputeWin'
    >
  >;
  let transactionsServiceMock: jest.Mocked<
    Pick<
      TransactionsService,
      'record' | 'findOrderByGatewayPayment' | 'sanitizePayloadForStorage'
    >
  >;
  let jwtAuthCacheServiceMock: jest.Mocked<
    Pick<JwtAuthCacheService, 'revokeAllBefore' | 'revokeUser'>
  >;
  let blocksServiceMock: jest.Mocked<
    Pick<BlocksService, 'getBlockedPartnerIds'>
  >;
  let eventEmitterMock: { emit: jest.Mock };

  const userId = '01J8VXYZUSER00000000000001';
  const planId = '01J8VXYZPLAN00000000000001';
  const orderId = '01J8VXYZORDER0000000000001';

  beforeEach(async () => {
    prisma = createPrismaMock();

    creditsServiceMock = {
      revokeCreditsForPaymentEvent: jest.fn().mockResolvedValue({
        requestedAmount: 10,
        revokedAmount: 10,
        shortfall: 0,
        balanceAfter: 0,
        candidateVoidLikeIds: [],
      }),
      restoreCreditsForDisputeWin: jest.fn().mockResolvedValue(undefined),
    };

    transactionsServiceMock = {
      record: jest.fn().mockResolvedValue({ id: 'tx_01J8VXYZ' }),
      findOrderByGatewayPayment: jest.fn().mockResolvedValue(null),
      sanitizePayloadForStorage: jest.fn(
        (payload) => payload as Prisma.InputJsonValue,
      ),
    };

    jwtAuthCacheServiceMock = {
      revokeAllBefore: jest.fn().mockResolvedValue(undefined),
      revokeUser: jest.fn().mockResolvedValue(undefined),
    };

    blocksServiceMock = {
      getBlockedPartnerIds: jest.fn().mockResolvedValue([]),
    };

    eventEmitterMock = {
      emit: jest.fn(),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        event: jest.fn(),
      }),
    };

    const configServiceMock = {
      get: jest
        .fn()
        .mockImplementation((key: string, defaultValue: unknown) => {
          if (key === 'NODE_ENV') return 'development';
          return defaultValue;
        }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        PaymentLifecycleService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: CreditsService, useValue: creditsServiceMock },
        { provide: TransactionsService, useValue: transactionsServiceMock },
        { provide: JwtAuthCacheService, useValue: jwtAuthCacheServiceMock },
        { provide: BlocksService, useValue: blocksServiceMock },
        { provide: EventEmitter2, useValue: eventEmitterMock },
        { provide: LoggerService, useValue: loggerServiceMock },
      ],
    }).compile();

    service = module.get(PaymentLifecycleService);

    (prisma.$transaction as jest.Mock).mockImplementation(async (callback) =>
      callback(prisma),
    );
  });

  describe('processRefund', () => {
    it('should skip non-positive refund amounts without treating them as full refunds', async () => {
      await service.processRefund({
        gateway: PaymentGateway.STRIPE,
        gatewayRefundId: 're_zero',
        gatewayPaymentId: 'pi_123',
        amount: 0,
      });

      expect(prisma.paymentRefund.findUnique).not.toHaveBeenCalled();
      expect(
        transactionsServiceMock.findOrderByGatewayPayment,
      ).not.toHaveBeenCalled();
    });

    it('should skip idempotently when gatewayRefundId was already processed', async () => {
      (prisma.paymentRefund.findUnique as jest.Mock).mockResolvedValue({
        id: 'refund_existing',
      });

      await service.processRefund({
        gateway: PaymentGateway.STRIPE,
        gatewayRefundId: 're_123',
        gatewayPaymentId: 'pi_123',
        amount: 5000,
      });

      expect(
        transactionsServiceMock.findOrderByGatewayPayment,
      ).not.toHaveBeenCalled();
    });

    it('should process a partial refund without suspending user or voiding likes', async () => {
      const baseOrder = {
        id: orderId,
        userId,
        planId,
        amount: 10000,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_1',
        status: PaymentOrderStatus.PAID,
        plan: { id: planId, creditsGranted: 10 },
        refunds: [],
        disputes: [],
        user: { id: userId, deletedAt: null },
      };

      (
        transactionsServiceMock.findOrderByGatewayPayment as jest.Mock
      ).mockResolvedValue(baseOrder);
      (prisma.paymentRefund.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue(
        baseOrder,
      );
      (transactionsServiceMock.record as jest.Mock).mockResolvedValue({
        id: 'tx_refund_1',
      });
      (
        creditsServiceMock.revokeCreditsForPaymentEvent as jest.Mock
      ).mockResolvedValue({
        requestedAmount: 5,
        revokedAmount: 5,
        shortfall: 0,
        balanceAfter: 5,
        candidateVoidLikeIds: ['like_1'],
      });
      (prisma.paymentRefund.create as jest.Mock).mockResolvedValue({
        id: 'refund_1',
        currency: 'INR',
      });

      await service.processRefund({
        gateway: PaymentGateway.RAZORPAY,
        gatewayRefundId: 'rfnd_partial_1',
        gatewayPaymentId: 'pay_1',
        amount: 5000,
      });

      expect(transactionsServiceMock.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: TransactionType.REFUND,
          gatewayTransactionId: 'rfnd_partial_1',
          amount: 50,
        }),
        prisma,
      );
      expect(
        creditsServiceMock.revokeCreditsForPaymentEvent,
      ).toHaveBeenCalledWith(
        {
          userId,
          maxAmount: 5,
          source: CreditSource.REFUND,
          referenceId: 'tx_refund_1',
        },
        prisma,
      );
      expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
        where: { id: orderId },
        data: { status: PaymentOrderStatus.PARTIALLY_REFUNDED },
      });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.like.updateMany).not.toHaveBeenCalled();
      expect(prisma.paymentOrderEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paymentOrderId: orderId,
            eventType: PaymentOrderEventType.REFUND_PROCESSED,
            newStatus: PaymentOrderStatus.PARTIALLY_REFUNDED,
          }),
        }),
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_REFUNDED_EVENT,
        expect.any(PaymentRefundedEvent),
      );
    });

    it('should skip credit clawback if an OPEN or LOST dispute already covers the order', async () => {
      const disputedOrder = {
        id: orderId,
        userId,
        planId,
        amount: 10000,
        currency: 'USD',
        countryCode: 'US',
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_1',
        status: PaymentOrderStatus.DISPUTED,
        plan: { id: planId, creditsGranted: 10 },
        refunds: [],
        disputes: [
          { id: 'disp_1', status: DisputeStatus.OPEN, creditsRevoked: 10 },
        ],
        user: { id: userId, deletedAt: null },
      };

      (
        transactionsServiceMock.findOrderByGatewayPayment as jest.Mock
      ).mockResolvedValue(disputedOrder);
      (prisma.paymentRefund.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue(
        disputedOrder,
      );
      (transactionsServiceMock.record as jest.Mock).mockResolvedValue({
        id: 'tx_refund_2',
      });
      (prisma.paymentRefund.create as jest.Mock).mockResolvedValue({
        id: 'refund_2',
        currency: 'USD',
      });

      await service.processRefund({
        gateway: PaymentGateway.STRIPE,
        gatewayRefundId: 're_after_dispute',
        gatewayPaymentId: 'pi_1',
        amount: 10000,
      });

      expect(
        creditsServiceMock.revokeCreditsForPaymentEvent,
      ).not.toHaveBeenCalled();
      expect(prisma.paymentOrder.update).not.toHaveBeenCalled();
    });
  });

  describe('processDispute', () => {
    it('OPEN: claws back credits, holds user, revokes sessions/JWT, and batch-voids shortfall likes and matches', async () => {
      const paidOrder = {
        id: orderId,
        userId,
        planId,
        amount: 5000,
        currency: 'USD',
        countryCode: 'US',
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_dispute_1',
        status: PaymentOrderStatus.PAID,
        plan: { id: planId, creditsGranted: 5 },
        refunds: [],
        disputes: [],
        user: {
          id: userId,
          status: UserStatus.ACTIVE,
          suspendedUntil: null,
          statusReason: null,
          deletedAt: null,
        },
      };

      (prisma.paymentDispute.findUnique as jest.Mock).mockResolvedValue(null);
      (
        transactionsServiceMock.findOrderByGatewayPayment as jest.Mock
      ).mockResolvedValue(paidOrder);
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue(
        paidOrder,
      );
      (transactionsServiceMock.record as jest.Mock).mockResolvedValue({
        id: 'tx_cb_1',
      });
      (
        creditsServiceMock.revokeCreditsForPaymentEvent as jest.Mock
      ).mockResolvedValue({
        requestedAmount: 5,
        revokedAmount: 4,
        shortfall: 1,
        balanceAfter: 0,
        candidateVoidLikeIds: ['like_6'],
      });
      (prisma.like.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'like_6',
          status: LikeStatus.MATCHED,
          matchAsLikeOne: {
            id: 'match_1',
            status: MatchStatus.ACTIVE,
            deletedAt: null,
            likeTwoId: 'like_other',
            userTwoId: 'other_user',
          },
          matchAsLikeTwo: null,
        },
      ]);
      (prisma.paymentDispute.create as jest.Mock).mockResolvedValue({
        id: 'disp_1',
        currency: 'USD',
      });

      await service.processDispute({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_123',
        action: 'OPEN',
        gatewayPaymentId: 'pi_123',
        amount: 5000,
        reason: 'fraudulent',
      });

      expect(prisma.like.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['like_6', 'like_other'] } },
        data: { status: LikeStatus.VOIDED },
      });
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['match_1'] } },
        data: expect.objectContaining({ status: MatchStatus.UNMATCHED }),
      });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: {
          status: UserStatus.SUSPENDED,
          suspendedUntil: null,
          statusReason: 'Payment dispute opened (dp_123)',
        },
      });
      expect(prisma.userSession.updateMany).toHaveBeenCalled();
      expect(jwtAuthCacheServiceMock.revokeAllBefore).toHaveBeenCalledWith(
        userId,
      );
      expect(jwtAuthCacheServiceMock.revokeUser).toHaveBeenCalledWith(userId);
      expect(prisma.paymentDispute.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: DisputeStatus.OPEN,
          creditsRequested: 5,
          creditsRevoked: 4,
          likesVoidedCount: 1,
          voidedLikeIds: ['like_6'],
          voidedMatchIds: ['match_1'],
          accountHeld: true,
        }),
      });
      expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
        where: { id: orderId },
        data: { status: PaymentOrderStatus.DISPUTED },
      });
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_DISPUTED_EVENT,
        expect.any(PaymentDisputedEvent),
      );
    });

    it('WON: restores credits, batch-reverts voided likes & matches inside tx, and lifts hold', async () => {
      (prisma.paymentDispute.findUnique as jest.Mock)
        .mockResolvedValueOnce({
          id: 'disp_1',
          status: DisputeStatus.OPEN,
          paymentOrderId: orderId,
        })
        .mockResolvedValueOnce({
          id: 'disp_1',
          gatewayDisputeId: 'dp_123',
          chargebackTransactionId: 'tx_cb_1',
          status: DisputeStatus.OPEN,
          amount: 5000,
          creditsRevoked: 4,
          accountHeld: true,
          voidedLikeSnapshots: [
            {
              likeId: 'like_6',
              previousStatus: LikeStatus.MATCHED,
              matchId: 'match_1',
              counterpartLikeId: 'like_other',
              counterpartUserId: 'other_user',
            },
          ],
          paymentOrder: {
            id: orderId,
            userId,
            amount: 5000,
            status: PaymentOrderStatus.DISPUTED,
            refunds: [],
            disputes: [{ id: 'disp_1', status: DisputeStatus.OPEN }],
            user: {
              id: userId,
              status: UserStatus.SUSPENDED,
              statusReason: 'Payment dispute opened (dp_123)',
              deletedAt: null,
            },
          },
        });

      (prisma.like.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'like_6', status: LikeStatus.VOIDED, deletedAt: null },
        { id: 'like_other', status: LikeStatus.VOIDED, deletedAt: null },
      ]);
      (prisma.match.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'match_1', status: MatchStatus.UNMATCHED },
      ]);
      (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'other_user', deletedAt: null },
      ]);
      (prisma.paymentDispute.count as jest.Mock).mockResolvedValue(0);

      await service.processDispute({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_123',
        action: 'WON',
      });

      expect(blocksServiceMock.getBlockedPartnerIds).toHaveBeenCalledWith(
        userId,
        prisma,
      );
      expect(
        creditsServiceMock.restoreCreditsForDisputeWin,
      ).toHaveBeenCalledWith(
        {
          userId,
          amount: 4,
          referenceId: 'disp_1',
        },
        prisma,
      );
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['match_1'] } },
        data: { status: MatchStatus.ACTIVE, deletedAt: null },
      });
      expect(prisma.like.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['like_6', 'like_other'] } },
        data: { status: LikeStatus.MATCHED },
      });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: {
          status: UserStatus.ACTIVE,
          suspendedUntil: null,
          statusReason: null,
        },
      });
      expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
        where: { id: orderId },
        data: { status: PaymentOrderStatus.PAID },
      });
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_DISPUTE_RESOLVED_EVENT,
        expect.any(PaymentDisputeResolvedEvent),
      );
    });

    it('WON: grants fallback credit if match cannot be restored due to block and keeps repeat disputer suspended', async () => {
      (
        blocksServiceMock.getBlockedPartnerIds as jest.Mock
      ).mockResolvedValueOnce(['other_user']);
      (prisma.paymentDispute.findUnique as jest.Mock)
        .mockResolvedValueOnce({
          id: 'disp_2',
          status: DisputeStatus.OPEN,
          paymentOrderId: orderId,
        })
        .mockResolvedValueOnce({
          id: 'disp_2',
          gatewayDisputeId: 'dp_repeat',
          chargebackTransactionId: 'tx_cb_2',
          status: DisputeStatus.OPEN,
          amount: 5000,
          creditsRevoked: 4,
          accountHeld: true,
          voidedLikeSnapshots: [
            {
              likeId: 'like_6',
              previousStatus: LikeStatus.MATCHED,
              matchId: 'match_1',
              counterpartLikeId: 'like_other',
              counterpartUserId: 'other_user',
            },
          ],
          paymentOrder: {
            id: orderId,
            userId,
            amount: 5000,
            status: PaymentOrderStatus.DISPUTED,
            refunds: [],
            disputes: [{ id: 'disp_2', status: DisputeStatus.OPEN }],
            user: {
              id: userId,
              status: UserStatus.SUSPENDED,
              statusReason: 'Payment dispute opened (dp_repeat)',
              deletedAt: null,
            },
          },
        });

      (prisma.like.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'like_6', status: LikeStatus.VOIDED, deletedAt: null },
        { id: 'like_other', status: LikeStatus.VOIDED, deletedAt: null },
      ]);
      (prisma.match.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'match_1', status: MatchStatus.UNMATCHED },
      ]);
      (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([
        { id: 'other_user', deletedAt: null },
      ]);
      (prisma.paymentDispute.count as jest.Mock).mockResolvedValue(1);

      await service.processDispute({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_repeat',
        action: 'WON',
      });

      expect(prisma.match.updateMany).not.toHaveBeenCalled();
      expect(
        creditsServiceMock.restoreCreditsForDisputeWin,
      ).toHaveBeenCalledTimes(2);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('LOST: transitions dispute to LOST, order to CHARGED_BACK, and keeps user SUSPENDED', async () => {
      (prisma.paymentDispute.findUnique as jest.Mock)
        .mockResolvedValueOnce({
          id: 'disp_3',
          status: DisputeStatus.OPEN,
          paymentOrderId: orderId,
        })
        .mockResolvedValueOnce({
          id: 'disp_3',
          gatewayDisputeId: 'dp_lost',
          chargebackTransactionId: 'tx_cb_3',
          status: DisputeStatus.OPEN,
          amount: 5000,
          creditsRevoked: 5,
          accountHeld: true,
          voidedLikeSnapshots: null,
          paymentOrder: {
            id: orderId,
            userId,
            amount: 5000,
            status: PaymentOrderStatus.DISPUTED,
            refunds: [],
            disputes: [{ id: 'disp_3', status: DisputeStatus.OPEN }],
            user: {
              id: userId,
              status: UserStatus.SUSPENDED,
              statusReason: 'Payment dispute opened (dp_lost)',
              deletedAt: null,
            },
          },
        });

      await service.processDispute({
        gateway: PaymentGateway.RAZORPAY,
        gatewayDisputeId: 'dp_lost',
        action: 'LOST',
      });

      expect(prisma.paymentDispute.update).toHaveBeenCalledWith({
        where: { id: 'disp_3' },
        data: expect.objectContaining({ status: DisputeStatus.LOST }),
      });
      expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
        where: { id: orderId },
        data: { status: PaymentOrderStatus.CHARGED_BACK },
      });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(
        creditsServiceMock.restoreCreditsForDisputeWin,
      ).not.toHaveBeenCalled();
    });

    it('WON (out-of-order without prior OPEN): records WON dispute directly without suspending user or revoking sessions', async () => {
      const paidOrder = {
        id: orderId,
        userId,
        planId,
        amount: 5000,
        currency: 'USD',
        countryCode: 'US',
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_won_ooo',
        status: PaymentOrderStatus.PAID,
      };

      (prisma.paymentDispute.findUnique as jest.Mock).mockResolvedValueOnce(
        null,
      );
      (
        transactionsServiceMock.findOrderByGatewayPayment as jest.Mock
      ).mockResolvedValueOnce(paidOrder);
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValueOnce(
        paidOrder,
      );
      (transactionsServiceMock.record as jest.Mock).mockResolvedValueOnce({
        id: 'tx_cb_ooo',
      });
      (prisma.paymentDispute.create as jest.Mock).mockResolvedValueOnce({
        id: 'disp_ooo',
      });

      await service.processDispute({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_ooo_won',
        action: 'WON',
        gatewayPaymentId: 'pi_ooo',
        amount: 5000,
      });

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(jwtAuthCacheServiceMock.revokeAllBefore).not.toHaveBeenCalled();
      expect(prisma.like.updateMany).not.toHaveBeenCalled();
      expect(prisma.paymentDispute.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          gatewayDisputeId: 'dp_ooo_won',
          status: DisputeStatus.WON,
          accountHeld: false,
        }),
      });
      expect(prisma.paymentOrderEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paymentOrderId: orderId,
            eventType: PaymentOrderEventType.DISPUTE_WON,
          }),
        }),
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_DISPUTE_RESOLVED_EVENT,
        expect.objectContaining({
          status: DisputeStatus.WON,
          accountRestored: false,
        }),
      );
    });
  });

  describe('getOrderTimeline & listDisputes', () => {
    it('should return full chronological timeline for an existing order', async () => {
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_1',
        status: PaymentOrderStatus.PAID,
        amount: 5000,
        currency: 'USD',
        countryCode: 'US',
        transactionId: 'tx_1',
        createdAt: new Date(),
        updatedAt: new Date(),
        refunds: [],
        disputes: [],
        events: [
          {
            id: 'evt_1',
            eventType: PaymentOrderEventType.ORDER_CREATED,
            previousStatus: null,
            newStatus: PaymentOrderStatus.PENDING,
            transactionId: null,
            refundId: null,
            disputeId: null,
            gatewayEventId: 'cs_1',
            amount: 5000,
            creditsDelta: null,
            metadata: null,
            occurredAt: new Date(),
            createdAt: new Date(),
          },
        ],
      });

      const timeline = await service.getOrderTimeline(orderId);
      expect(timeline.order.id).toBe(orderId);
      expect(timeline.events).toHaveLength(1);
    });

    it('should throw OrderNotFoundException when timeline order does not exist', async () => {
      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(service.getOrderTimeline('missing')).rejects.toThrow(
        OrderNotFoundException,
      );
    });

    it('should return paginated disputes', async () => {
      (prisma.paymentDispute.count as jest.Mock).mockResolvedValue(1);
      (prisma.paymentDispute.findMany as jest.Mock).mockResolvedValue([
        { id: 'disp_1', status: DisputeStatus.OPEN },
      ]);

      const result = await service.listDisputes({
        page: 1,
        limit: 10,
        status: DisputeStatus.OPEN,
      });

      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });
  });
});
