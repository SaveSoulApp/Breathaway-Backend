import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditSource,
  DisputeStatus,
  DisputeType,
  LikeStatus,
  MatchStatus,
  PaymentEventActorType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  PaymentRefundType,
  PaymentResolutionSource,
  Prisma,
  TransactionChannel,
  TransactionEnvironment,
  TransactionStatus,
  TransactionType,
  UserStatus,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  enqueuePostCommit,
  lockPaymentOrderForUpdate,
  runInTransactionWithPostCommit,
} from '@infrastructure/database/transaction.utils';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';
import { BlocksService } from '@modules/blocks/blocks.service';
import { CreditsService } from '@modules/credits/credits.service';
import { LikesConfig } from '@modules/likes/config/likes.config';
import { TransactionsService } from '@modules/transactions/transactions.service';

import {
  OrderNotFoundException,
  PaymentDisputeAlreadyResolvedException,
  PaymentDisputeNotFoundException,
  PaymentOrderNotReadyException,
} from './application/exceptions';
import {
  ListPaymentDisputesQueryDto,
  PaginatedPaymentDisputesResponseDto,
  PaymentOrderTimelineResponseDto,
} from './dto';
import {
  PAYMENT_DISPUTE_RESOLVED_EVENT,
  PAYMENT_DISPUTED_EVENT,
  PAYMENT_REFUNDED_EVENT,
  PaymentDisputedEvent,
  PaymentDisputeResolvedEvent,
  PaymentRefundedEvent,
} from './events';
import {
  internalAmountToMajorDecimal,
  SmallestUnitAmount,
} from './utils/currency-units.utils';

const DISPUTE_HOLD_REASON_PREFIX = 'Payment dispute opened';
const PENDING_ORDER_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export type DisputeAction =
  | 'OPEN'
  | 'INQUIRY_OPEN'
  | 'UPDATE'
  | 'INQUIRY_CLOSED'
  | 'WON'
  | 'LOST';

export interface ProcessRefundParams {
  gateway: PaymentGateway;
  gatewayRefundId: string;
  gatewayPaymentId?: string;
  gatewayOrderId?: string;
  gatewayEventId?: string;
  /** Refunded amount in internal `price * 100` smallest currency unit. */
  amount: SmallestUnitAmount | number;
  currency?: string;
  reason?: string;
  refundType?: PaymentRefundType;
  gatewayStatus?: string;
  acquirerRef?: string;
  actorType?: PaymentEventActorType;
  actorId?: string;
  occurredAt?: Date;
  rawPayload?: Record<string, unknown>;
}

export interface ProcessDisputeParams {
  gateway: PaymentGateway;
  gatewayDisputeId: string;
  action: DisputeAction;
  gatewayPaymentId?: string;
  gatewayOrderId?: string;
  gatewayEventId?: string;
  /** Disputed amount in internal `price * 100` smallest currency unit. */
  amount?: SmallestUnitAmount | number;
  currency?: string;
  reason?: string;
  disputeType?: DisputeType;
  gatewayStatus?: string;
  paymentMethod?: string;
  feeAmount?: number;
  respondBy?: Date;
  resolutionSource?: PaymentResolutionSource;
  actorType?: PaymentEventActorType;
  actorId?: string;
  restoreAccountHold?: boolean;
  occurredAt?: Date;
  rawPayload?: Record<string, unknown>;
}

export interface RecordOrderEventParams {
  paymentOrderId: string;
  eventType: PaymentOrderEventType;
  actorType?: PaymentEventActorType;
  actorId?: string | null;
  previousStatus?: PaymentOrderStatus | null;
  newStatus?: PaymentOrderStatus | null;
  transactionId?: string | null;
  refundId?: string | null;
  disputeId?: string | null;
  gatewayEventId?: string | null;
  amount?: number | null;
  creditsDelta?: number | null;
  metadata?: Prisma.InputJsonValue;
  occurredAt?: Date;
}

interface VoidedLikeSnapshot {
  likeId: string;
  previousStatus: LikeStatus;
  matchId?: string | null;
  counterpartLikeId?: string | null;
  counterpartUserId?: string | null;
}

/**
 * Owns post-capture web payment lifecycle workflows: refunds, chargeback/dispute
 * transitions (`OPEN` → `WON` | `LOST`), atomic `PaymentOrderEvent` timeline
 * recording, credit/like/match clawback & restoration, and admin timeline queries.
 */
@Injectable()
export class PaymentLifecycleService extends BaseService {
  private readonly isProduction: boolean;

  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly creditsService: CreditsService,
    private readonly transactionsService: TransactionsService,
    private readonly jwtAuthCacheService: JwtAuthCacheService,
    private readonly blocksService: BlocksService,
  ) {
    super(logger);
    this.isProduction = isProductionEnvironment(this.configService);
  }

  /**
   * Records an immutable `PaymentOrderEvent` entry inside the supplied Prisma
   * client or transaction context so order state transitions and timeline rows
   * commit or roll back atomically.
   */
  async recordOrderEvent(
    client: Prisma.TransactionClient | PrismaService,
    params: RecordOrderEventParams,
  ): Promise<void> {
    if (typeof client.paymentOrderEvent?.create !== 'function') {
      return;
    }

    await client.paymentOrderEvent.create({
      data: {
        paymentOrderId: params.paymentOrderId,
        eventType: params.eventType,
        actorType: params.actorType ?? PaymentEventActorType.SYSTEM,
        actorId: params.actorId ?? null,
        previousStatus: params.previousStatus ?? null,
        newStatus: params.newStatus ?? null,
        transactionId: params.transactionId ?? null,
        refundId: params.refundId ?? null,
        disputeId: params.disputeId ?? null,
        gatewayEventId: params.gatewayEventId ?? null,
        amount: params.amount ?? null,
        creditsDelta: params.creditsDelta ?? null,
        metadata: params.metadata ?? Prisma.DbNull,
        occurredAt: params.occurredAt ?? DateUtil.now(),
      },
    });
  }

  /**
   * Idempotently records a merchant/support-initiated refund, claws back up to the
   * proportional unspent credits (`min(proportional, availableBalance)`), and
   * transitions the `PaymentOrder` to `PARTIALLY_REFUNDED` or `REFUNDED`.
   */
  async processRefund(params: ProcessRefundParams): Promise<void> {
    const {
      gateway,
      gatewayRefundId,
      gatewayPaymentId,
      gatewayOrderId,
      gatewayEventId,
      amount,
      currency,
      reason,
      refundType = PaymentRefundType.MERCHANT_INITIATED,
      gatewayStatus,
      acquirerRef,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();
    const ctx = {
      gateway,
      gatewayRefundId,
      gatewayPaymentId,
      gatewayOrderId,
      step: 'process_refund',
    };

    if (!Number.isFinite(amount) || amount <= 0) {
      this.logger.warn(
        'Refund webhook: non-positive refund amount — skipping',
        { ...ctx, amount, step: 'validate_refund_amount' },
      );
      return;
    }

    const existingRefund = await this.prisma.paymentRefund.findUnique({
      where: {
        gateway_gatewayRefundId: { gateway, gatewayRefundId },
      },
      select: { id: true },
    });
    if (existingRefund) {
      this.logger.debug('Refund already processed — idempotent skip', ctx);
      return;
    }

    const orderId = await this.transactionsService.findOrderIdByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!orderId) {
      this.logger.warn(
        'Refund webhook: matching PaymentOrder not found — skipping',
        ctx,
      );
      return;
    }

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        await lockPaymentOrderForUpdate(tx, orderId);

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: orderId },
          include: {
            plan: { select: { id: true, creditsGranted: true } },
            refunds: {
              select: { id: true, amount: true, creditsRevoked: true },
            },
            disputes: {
              select: { id: true, status: true, creditsRevoked: true },
            },
            user: { select: { id: true, deletedAt: true } },
          },
        });

        if (!lockedOrder) {
          this.logger.warn('Refund webhook: order missing — skipping', {
            ...ctx,
            orderId,
            step: 'validate_refund_order',
          });
          return;
        }

        if (lockedOrder.status === PaymentOrderStatus.PENDING) {
          const ageMs =
            DateUtil.now().getTime() - lockedOrder.createdAt.getTime();
          if (ageMs < PENDING_ORDER_RETRY_WINDOW_MS) {
            this.logger.warn(
              'Refund webhook arrived while order is still PENDING — requesting retry',
              { ...ctx, orderId, ageMs, step: 'validate_refund_order' },
            );
            throw new PaymentOrderNotReadyException(orderId);
          }
          this.logger.warn(
            'Refund webhook: stale PENDING order (>24h) — skipping',
            { ...ctx, orderId, step: 'validate_refund_order' },
          );
          return;
        }

        const refundAmount = Math.min(Math.round(amount), lockedOrder.amount);
        const normalizedCurrency = (
          currency ?? lockedOrder.currency
        ).toUpperCase();

        const refundTx = await this.transactionsService.record(
          {
            userId: lockedOrder.userId ?? undefined,
            gateway,
            gatewayTransactionId: gatewayRefundId,
            gatewayEventId:
              gatewayEventId ?? gatewayOrderId ?? lockedOrder.gatewayOrderId,
            type: TransactionType.REFUND,
            status: TransactionStatus.COMPLETED,
            environment,
            channel: TransactionChannel.WEB,
            productId: lockedOrder.planId,
            creditsGranted: 0,
            amount: internalAmountToMajorDecimal(
              refundAmount,
              normalizedCurrency,
            ),
            currency: normalizedCurrency,
            countryCode: lockedOrder.countryCode,
            occurredAt: occurredAt.toISOString(),
            rawPayload,
          },
          tx,
        );

        const hasOpenOrLostDispute = lockedOrder.disputes.some(
          (d) =>
            d.status === DisputeStatus.OPEN || d.status === DisputeStatus.LOST,
        );
        const alreadyRevoked =
          lockedOrder.refunds.reduce((sum, r) => sum + r.creditsRevoked, 0) +
          lockedOrder.disputes
            .filter((d) => d.status !== DisputeStatus.WON)
            .reduce((sum, d) => sum + d.creditsRevoked, 0);

        const remainingRevocable = Math.max(
          0,
          lockedOrder.plan.creditsGranted - alreadyRevoked,
        );

        const cumulativeRefunded =
          lockedOrder.refunds.reduce((sum, r) => sum + r.amount, 0) +
          refundAmount;
        const isFullRefund = cumulativeRefunded >= lockedOrder.amount;

        let creditsToRevoke = 0;
        if (!hasOpenOrLostDispute && remainingRevocable > 0) {
          const targetCumulativeRevoked = isFullRefund
            ? lockedOrder.plan.creditsGranted
            : lockedOrder.amount > 0
              ? Math.floor(
                  lockedOrder.plan.creditsGranted *
                    (cumulativeRefunded / lockedOrder.amount),
                )
              : lockedOrder.plan.creditsGranted;
          creditsToRevoke = Math.min(
            remainingRevocable,
            Math.max(0, targetCumulativeRevoked - alreadyRevoked),
          );
        }

        let revokedAmount = 0;
        if (
          creditsToRevoke > 0 &&
          lockedOrder.userId &&
          lockedOrder.user &&
          !lockedOrder.user.deletedAt
        ) {
          const revokeResult =
            await this.creditsService.revokeCreditsForPaymentEvent(
              {
                userId: lockedOrder.userId,
                maxAmount: creditsToRevoke,
                source: CreditSource.REFUND,
                referenceId: refundTx.id,
                purchaseTransactionId: lockedOrder.transactionId ?? undefined,
              },
              tx,
            );
          revokedAmount = revokeResult.revokedAmount;
        }

        const sanitizedPayload = rawPayload
          ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
          : Prisma.DbNull;

        const refundRow = await tx.paymentRefund.create({
          data: {
            paymentOrderId: lockedOrder.id,
            userId: lockedOrder.userId,
            refundTransactionId: refundTx.id,
            gateway,
            gatewayRefundId,
            refundType,
            gatewayStatus: gatewayStatus?.slice(0, 64) ?? null,
            acquirerRef: acquirerRef?.slice(0, 128) ?? null,
            amount: refundAmount,
            currency: normalizedCurrency,
            creditsRevoked: revokedAmount,
            reason: reason?.slice(0, 255) ?? null,
            occurredAt,
            rawPayload: sanitizedPayload,
          },
        });

        let nextOrderStatus = lockedOrder.status;
        if (
          lockedOrder.status === PaymentOrderStatus.PAID ||
          lockedOrder.status === PaymentOrderStatus.PARTIALLY_REFUNDED
        ) {
          nextOrderStatus = isFullRefund
            ? PaymentOrderStatus.REFUNDED
            : PaymentOrderStatus.PARTIALLY_REFUNDED;

          await tx.paymentOrder.update({
            where: { id: lockedOrder.id },
            data: { status: nextOrderStatus },
          });

          if (isFullRefund && lockedOrder.transactionId) {
            await tx.transaction.update({
              where: { id: lockedOrder.transactionId },
              data: { status: TransactionStatus.REFUNDED },
            });
          }
        }

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.REFUND_PROCESSED,
          actorType,
          actorId: actorId ?? null,
          previousStatus: lockedOrder.status,
          newStatus: nextOrderStatus,
          transactionId: refundTx.id,
          refundId: refundRow.id,
          gatewayEventId: gatewayEventId ?? gatewayRefundId,
          amount: refundAmount,
          creditsDelta: revokedAmount > 0 ? -revokedAmount : 0,
          occurredAt,
          metadata: {
            gatewayRefundId,
            refundType,
            gatewayStatus: gatewayStatus ?? null,
            acquirerRef: acquirerRef ?? null,
            reason: reason ?? null,
            isFullRefund,
            skippedClawbackDueToDispute: hasOpenOrLostDispute,
          },
        });

        if (revokedAmount > 0) {
          await this.recordOrderEvent(tx, {
            paymentOrderId: lockedOrder.id,
            eventType: PaymentOrderEventType.CREDITS_REVOKED,
            actorType,
            actorId: actorId ?? null,
            transactionId: refundTx.id,
            refundId: refundRow.id,
            creditsDelta: -revokedAmount,
            occurredAt,
            metadata: {
              source: CreditSource.REFUND,
              requestedCredits: creditsToRevoke,
            },
          });
        }

        enqueuePostCommit(tx, () => {
          if (lockedOrder.userId) {
            this.emitAuditLog({
              actionType: AuditActionType.PAYMENT_REFUNDED,
              userId: lockedOrder.userId,
              resourceId: refundRow.id,
              actorType:
                actorType === PaymentEventActorType.ADMIN
                  ? AuditActorType.ADMIN
                  : AuditActorType.SYSTEM,
              metadata: {
                orderId: lockedOrder.id,
                refundTransactionId: refundTx.id,
                gateway,
                gatewayRefundId,
                refundType,
                acquirerRef: acquirerRef ?? null,
                amount: refundAmount,
                currency: refundRow.currency,
                creditsRevoked: revokedAmount,
                isFullRefund,
                actorType,
              },
            });
          }

          this.eventEmitter.emit(
            PAYMENT_REFUNDED_EVENT,
            new PaymentRefundedEvent(
              lockedOrder.userId,
              lockedOrder.id,
              refundRow.id,
              refundTx.id,
              refundAmount,
              refundRow.currency,
              revokedAmount,
              isFullRefund,
            ),
          );

          this.logger.event(LOG_EVENT.PAYMENT_REFUNDED, {
            ...ctx,
            orderId: lockedOrder.id,
            userId: lockedOrder.userId,
            refundId: refundRow.id,
            refundTransactionId: refundTx.id,
            amount: refundAmount,
            creditsRevoked: revokedAmount,
            isFullRefund,
          });
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Refund webhook: concurrent redelivery already processed',
          ctx,
        );
        return;
      }
      this.logger.error('Refund processing failed', {
        ...ctx,
        step: 'process_refund_tx',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Processes inbound chargeback / dispute lifecycle events (`OPEN`, `WON`, `LOST`),
   * where `WON` means BreathAway won and `LOST` means BreathAway lost.
   */
  async processDispute(params: ProcessDisputeParams): Promise<void> {
    const ctx = {
      gateway: params.gateway,
      gatewayDisputeId: params.gatewayDisputeId,
      action: params.action,
      gatewayPaymentId: params.gatewayPaymentId,
      gatewayOrderId: params.gatewayOrderId,
      step: 'process_dispute',
    };

    if (params.action === 'OPEN') {
      await this.handleDisputeOpened(params, ctx);
      return;
    }

    if (params.action === 'INQUIRY_OPEN') {
      await this.handleInquiryOpened(params, ctx);
      return;
    }

    if (params.action === 'UPDATE') {
      await this.handleDisputeUpdated(params, ctx);
      return;
    }

    if (params.action === 'INQUIRY_CLOSED') {
      await this.handleInquiryClosed(params, ctx);
      return;
    }

    await this.handleDisputeClosed(params, ctx);
  }

  /**
   * Returns the complete chronological lifecycle story for a `PaymentOrder`.
   */
  async getOrderTimeline(
    orderId: string,
  ): Promise<PaymentOrderTimelineResponseDto> {
    const order = await this.prisma.paymentOrder.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        planId: true,
        gateway: true,
        gatewayOrderId: true,
        status: true,
        amount: true,
        currency: true,
        countryCode: true,
        transactionId: true,
        createdAt: true,
        updatedAt: true,
        refunds: {
          orderBy: { occurredAt: 'asc' },
          select: {
            id: true,
            refundTransactionId: true,
            gateway: true,
            gatewayRefundId: true,
            refundType: true,
            gatewayStatus: true,
            acquirerRef: true,
            amount: true,
            currency: true,
            creditsRevoked: true,
            reason: true,
            occurredAt: true,
            createdAt: true,
          },
        },
        disputes: {
          orderBy: { openedAt: 'asc' },
          select: {
            id: true,
            paymentOrderId: true,
            userId: true,
            chargebackTransactionId: true,
            gateway: true,
            gatewayDisputeId: true,
            disputeType: true,
            status: true,
            gatewayStatus: true,
            paymentMethod: true,
            amount: true,
            feeAmount: true,
            currency: true,
            reason: true,
            creditsRequested: true,
            creditsRevoked: true,
            likesVoidedCount: true,
            voidedLikeIds: true,
            voidedMatchIds: true,
            accountHeld: true,
            openedAt: true,
            respondBy: true,
            closedAt: true,
            resolutionSource: true,
            resolvedBy: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        events: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            eventType: true,
            actorType: true,
            actorId: true,
            previousStatus: true,
            newStatus: true,
            transactionId: true,
            refundId: true,
            disputeId: true,
            gatewayEventId: true,
            amount: true,
            creditsDelta: true,
            metadata: true,
            occurredAt: true,
            createdAt: true,
          },
        },
      },
    });

    if (!order) {
      throw new OrderNotFoundException();
    }

    const { refunds, disputes, events, ...orderSummary } = order;
    return {
      order: orderSummary,
      refunds,
      disputes,
      events,
    };
  }

  /**
   * Lists paginated payment disputes for administrative review.
   */
  async listDisputes(
    query: ListPaymentDisputesQueryDto,
  ): Promise<PaginatedPaymentDisputesResponseDto> {
    const safeLimit = Math.min(100, Math.max(1, query.limit ?? 20));
    const safePage = Math.max(1, query.page ?? 1);
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.PaymentDisputeWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.disputeType ? { disputeType: query.disputeType } : {}),
      ...(query.gateway ? { gateway: query.gateway } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.paymentOrderId ? { paymentOrderId: query.paymentOrderId } : {}),
      ...(query.dueBefore
        ? { respondBy: { lte: new Date(query.dueBefore) } }
        : {}),
    };

    const orderBy: Prisma.PaymentDisputeOrderByWithRelationInput =
      query.sortBy === 'respondBy'
        ? { respondBy: 'asc' }
        : { openedAt: 'desc' };

    const [total, data] = await Promise.all([
      this.prisma.paymentDispute.count({ where }),
      this.prisma.paymentDispute.findMany({
        where,
        orderBy,
        skip,
        take: safeLimit,
        select: {
          id: true,
          paymentOrderId: true,
          userId: true,
          chargebackTransactionId: true,
          gateway: true,
          gatewayDisputeId: true,
          disputeType: true,
          status: true,
          gatewayStatus: true,
          paymentMethod: true,
          amount: true,
          feeAmount: true,
          currency: true,
          reason: true,
          creditsRequested: true,
          creditsRevoked: true,
          likesVoidedCount: true,
          voidedLikeIds: true,
          voidedMatchIds: true,
          accountHeld: true,
          openedAt: true,
          respondBy: true,
          closedAt: true,
          resolutionSource: true,
          resolvedBy: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    return {
      data,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNext: safePage < totalPages,
        hasPrev: safePage > 1 && total > 0,
      },
    };
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Private dispute handlers & batch helpers
  // ────────────────────────────────────────────────────────────────────────────

  private async handleDisputeOpened(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      gatewayPaymentId,
      gatewayOrderId,
      gatewayEventId,
      amount,
      currency,
      reason,
      disputeType = DisputeType.CHARGEBACK,
      gatewayStatus,
      paymentMethod,
      feeAmount,
      respondBy,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const existing = await this.prisma.paymentDispute.findUnique({
      where: {
        gateway_gatewayDisputeId: { gateway, gatewayDisputeId },
      },
      select: { id: true },
    });
    if (existing) {
      this.logger.debug('Dispute already opened — idempotent skip', ctx);
      return;
    }

    const orderId = await this.transactionsService.findOrderIdByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!orderId) {
      this.logger.warn(
        'Dispute webhook: matching PaymentOrder not found — skipping',
        ctx,
      );
      return;
    }

    let shouldRevokeAuthCache = false;
    let heldUserId: string | null = null;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        await lockPaymentOrderForUpdate(tx, orderId);

        const existingInTx = await tx.paymentDispute.findUnique({
          where: {
            gateway_gatewayDisputeId: { gateway, gatewayDisputeId },
          },
          select: { id: true },
        });
        if (existingInTx) {
          this.logger.debug(
            'Dispute already recorded inside lock — idempotent skip',
            ctx,
          );
          return;
        }

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: orderId },
          include: {
            plan: { select: { id: true, creditsGranted: true } },
            refunds: { select: { id: true, creditsRevoked: true } },
            disputes: {
              select: { id: true, status: true, creditsRevoked: true },
            },
            user: {
              select: {
                id: true,
                status: true,
                suspendedUntil: true,
                statusReason: true,
                deletedAt: true,
              },
            },
          },
        });

        if (!lockedOrder) {
          this.logger.warn('Dispute webhook: order missing — skipping', {
            ...ctx,
            orderId,
            step: 'validate_dispute_order',
          });
          return;
        }

        if (lockedOrder.status === PaymentOrderStatus.PENDING) {
          const ageMs =
            DateUtil.now().getTime() - lockedOrder.createdAt.getTime();
          if (ageMs < PENDING_ORDER_RETRY_WINDOW_MS) {
            this.logger.warn(
              'Dispute webhook arrived while order is still PENDING — requesting retry',
              { ...ctx, orderId, ageMs, step: 'validate_dispute_order' },
            );
            throw new PaymentOrderNotReadyException(orderId);
          }
          this.logger.warn(
            'Dispute webhook: stale PENDING order (>24h) — skipping',
            { ...ctx, orderId, step: 'validate_dispute_order' },
          );
          return;
        }

        const disputedAmount =
          amount && amount > 0
            ? Math.min(Math.round(amount), lockedOrder.amount)
            : lockedOrder.amount;
        const normalizedCurrency = (
          currency ?? lockedOrder.currency
        ).toUpperCase();

        const clawback = await this.executeChargebackClawbackAndHoldTx({
          tx,
          order: lockedOrder,
          disputedAmount,
          normalizedCurrency,
          gateway,
          gatewayDisputeId,
          gatewayEventId:
            gatewayEventId ?? gatewayOrderId ?? lockedOrder.gatewayOrderId,
          occurredAt,
          rawPayload,
        });
        shouldRevokeAuthCache = clawback.shouldRevokeAuthCache;
        heldUserId = clawback.heldUserId;

        const sanitizedPayload = rawPayload
          ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
          : Prisma.DbNull;

        const disputeRow = await tx.paymentDispute.create({
          data: {
            paymentOrderId: lockedOrder.id,
            userId: lockedOrder.userId,
            chargebackTransactionId: clawback.chargebackTx.id,
            gateway,
            gatewayDisputeId,
            disputeType,
            status: DisputeStatus.OPEN,
            gatewayStatus: gatewayStatus?.slice(0, 64) ?? null,
            paymentMethod: paymentMethod?.slice(0, 32) ?? null,
            amount: disputedAmount,
            feeAmount: feeAmount ?? null,
            currency: normalizedCurrency,
            reason: reason?.slice(0, 255) ?? null,
            creditsRequested: clawback.creditsRequested,
            creditsRevoked: clawback.revokedAmount,
            likesVoidedCount: clawback.voidedLikeIds.length,
            voidedLikeIds: clawback.voidedLikeIds,
            voidedMatchIds: clawback.voidedMatchIds,
            voidedLikeSnapshots:
              clawback.voidedLikeSnapshots.length > 0
                ? (clawback.voidedLikeSnapshots as unknown as Prisma.InputJsonValue)
                : Prisma.DbNull,
            accountHeld: clawback.accountHeld,
            openedAt: occurredAt,
            respondBy: respondBy ?? null,
            rawPayload: sanitizedPayload,
          },
        });

        await tx.paymentOrder.update({
          where: { id: lockedOrder.id },
          data: { status: PaymentOrderStatus.DISPUTED },
        });

        if (lockedOrder.transactionId) {
          await tx.transaction.update({
            where: { id: lockedOrder.transactionId },
            data: { status: TransactionStatus.DISPUTED },
          });
        }

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.DISPUTE_OPENED,
          actorType,
          actorId: actorId ?? null,
          previousStatus: lockedOrder.status,
          newStatus: PaymentOrderStatus.DISPUTED,
          transactionId: clawback.chargebackTx.id,
          disputeId: disputeRow.id,
          gatewayEventId: gatewayEventId ?? gatewayDisputeId,
          amount: disputedAmount,
          occurredAt,
          metadata: {
            gatewayDisputeId,
            disputeType,
            gatewayStatus: gatewayStatus ?? null,
            paymentMethod: paymentMethod ?? null,
            respondBy: respondBy?.toISOString() ?? null,
            reason: reason ?? null,
            creditsRequested: clawback.creditsRequested,
          },
        });

        await this.recordChargebackClawbackEventsTx({
          tx,
          paymentOrderId: lockedOrder.id,
          disputeId: disputeRow.id,
          chargebackTransactionId: clawback.chargebackTx.id,
          gatewayDisputeId,
          actorType,
          actorId: actorId ?? null,
          occurredAt,
          clawback,
        });

        enqueuePostCommit(tx, () =>
          this.emitDisputeOpenedSideEffects({
            ctx,
            userId: lockedOrder.userId,
            orderId: lockedOrder.id,
            gateway,
            gatewayDisputeId,
            disputeId: disputeRow.id,
            disputedAmount,
            currency: disputeRow.currency,
            revokedAmount: clawback.revokedAmount,
            voidedLikeIds: clawback.voidedLikeIds,
            voidedMatchIds: clawback.voidedMatchIds,
            voidedLikeSnapshots: clawback.voidedLikeSnapshots,
            accountHeld: clawback.accountHeld,
            disputeType,
            respondBy: respondBy ?? null,
          }),
        );
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Dispute webhook: concurrent redelivery already opened dispute',
          ctx,
        );
        return;
      }
      this.logger.error('Failed to process opened payment dispute', {
        ...ctx,
        step: 'process_dispute_open_tx',
        err: serializeError(error),
      });
      throw error;
    }

    if (shouldRevokeAuthCache && heldUserId) {
      await this.revokeUserAuthCache(heldUserId, ctx);
    }
  }

  private async handleDisputeClosed(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      action,
      gatewayEventId,
      gatewayStatus,
      reason,
      resolutionSource = PaymentResolutionSource.WEBHOOK,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const targetDisputeStatus =
      action === 'WON' ? DisputeStatus.WON : DisputeStatus.LOST;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    let dispute = await this.prisma.paymentDispute.findUnique({
      where: {
        gateway_gatewayDisputeId: { gateway, gatewayDisputeId },
      },
      select: { id: true, status: true, paymentOrderId: true },
    });

    if (!dispute) {
      if (action === 'WON') {
        await this.recordOutOfOrderWonDispute(params, ctx);
        return;
      }

      await this.handleDisputeOpened({ ...params, action: 'OPEN' }, ctx);
      dispute = await this.prisma.paymentDispute.findUnique({
        where: {
          gateway_gatewayDisputeId: { gateway, gatewayDisputeId },
        },
        select: { id: true, status: true, paymentOrderId: true },
      });
      if (!dispute) {
        return;
      }
    }

    if (dispute.status !== DisputeStatus.OPEN) {
      this.logger.warn(
        `Dispute already in terminal status ${dispute.status} — ignoring ${targetDisputeStatus}`,
        ctx,
      );
      return;
    }

    await runInTransactionWithPostCommit(this.prisma, async (tx) => {
      await lockPaymentOrderForUpdate(tx, dispute.paymentOrderId);

      const freshDispute = await tx.paymentDispute.findUnique({
        where: { id: dispute.id },
        include: {
          paymentOrder: {
            include: {
              refunds: { select: { amount: true } },
              disputes: { select: { id: true, status: true } },
              user: {
                select: {
                  id: true,
                  status: true,
                  statusReason: true,
                  deletedAt: true,
                },
              },
            },
          },
        },
      });

      if (!freshDispute || freshDispute.status !== DisputeStatus.OPEN) {
        return;
      }

      const order = freshDispute.paymentOrder;
      const sanitizedPayload = rawPayload
        ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
        : undefined;
      const mergedPayload =
        sanitizedPayload !== undefined
          ? ({
              opened: freshDispute.rawPayload ?? null,
              closed: sanitizedPayload,
            } as Prisma.InputJsonValue)
          : undefined;

      await tx.paymentDispute.update({
        where: { id: freshDispute.id },
        data: {
          status: targetDisputeStatus,
          ...(gatewayStatus
            ? { gatewayStatus: gatewayStatus.slice(0, 64) }
            : {}),
          closedAt: occurredAt,
          resolutionSource,
          resolvedBy:
            actorId?.slice(0, 128) ??
            (resolutionSource === PaymentResolutionSource.WEBHOOK
              ? 'webhook'
              : null),
          ...(mergedPayload ? { rawPayload: mergedPayload } : {}),
        },
      });

      const nextOrderStatus = this.resolvePostDisputeOrderStatus(
        order.status,
        order.amount,
        order.refunds,
        order.disputes.map((d) =>
          d.id === freshDispute.id ? { ...d, status: targetDisputeStatus } : d,
        ),
      );

      await tx.paymentOrder.update({
        where: { id: order.id },
        data: { status: nextOrderStatus },
      });

      if (order.transactionId) {
        const nextTxStatus =
          nextOrderStatus === PaymentOrderStatus.CHARGED_BACK
            ? TransactionStatus.CHARGED_BACK
            : nextOrderStatus === PaymentOrderStatus.DISPUTED
              ? TransactionStatus.DISPUTED
              : nextOrderStatus === PaymentOrderStatus.REFUNDED
                ? TransactionStatus.REFUNDED
                : TransactionStatus.COMPLETED;
        await tx.transaction.update({
          where: { id: order.transactionId },
          data: { status: nextTxStatus },
        });
      }

      // Exclude won disputes from totalChargebacks in financial reports by
      // marking the provisional CHARGEBACK transaction FAILED rather than COMPLETED.
      if (
        targetDisputeStatus === DisputeStatus.WON &&
        freshDispute.chargebackTransactionId
      ) {
        await tx.transaction.update({
          where: { id: freshDispute.chargebackTransactionId },
          data: { status: TransactionStatus.FAILED },
        });
      }

      await this.recordOrderEvent(tx, {
        paymentOrderId: order.id,
        eventType:
          resolutionSource === PaymentResolutionSource.ADMIN
            ? PaymentOrderEventType.ADMIN_DISPUTE_RESOLVED
            : targetDisputeStatus === DisputeStatus.WON
              ? PaymentOrderEventType.DISPUTE_WON
              : PaymentOrderEventType.DISPUTE_LOST,
        actorType,
        actorId: actorId ?? null,
        previousStatus: order.status,
        newStatus: nextOrderStatus,
        transactionId: freshDispute.chargebackTransactionId,
        disputeId: freshDispute.id,
        gatewayEventId: gatewayEventId ?? gatewayDisputeId,
        amount: freshDispute.amount,
        occurredAt,
        metadata: {
          gatewayDisputeId,
          outcome: targetDisputeStatus,
          resolutionSource,
          gatewayStatus: gatewayStatus ?? null,
          ...(reason ? { adminReason: reason } : {}),
        },
      });

      let creditsRestored = 0;
      let likesRestoredCount = 0;
      let matchesRestoredCount = 0;
      let restoredLikeIds: string[] = [];
      let restoredMatchIds: string[] = [];
      let accountRestored = false;

      const activeUser =
        order.user && !order.user.deletedAt ? order.user : null;

      if (targetDisputeStatus === DisputeStatus.WON && activeUser) {
        if (freshDispute.creditsRevoked > 0) {
          await this.creditsService.restoreCreditsForDisputeWin(
            {
              userId: activeUser.id,
              amount: freshDispute.creditsRevoked,
              referenceId: freshDispute.id,
            },
            tx,
          );
          creditsRestored += freshDispute.creditsRevoked;

          await this.recordOrderEvent(tx, {
            paymentOrderId: order.id,
            eventType: PaymentOrderEventType.CREDITS_RESTORED,
            actorType,
            actorId: actorId ?? null,
            disputeId: freshDispute.id,
            creditsDelta: freshDispute.creditsRevoked,
            occurredAt,
            metadata: {
              source: CreditSource.DISPUTE_REVERSAL,
              reason: 'DISPUTE_WON',
            },
          });
        }

        const snapshots = Array.isArray(freshDispute.voidedLikeSnapshots)
          ? (freshDispute.voidedLikeSnapshots as unknown as VoidedLikeSnapshot[])
          : [];

        if (snapshots.length > 0) {
          const reversal = await this.restoreLikesAndMatchesForWonDispute(
            tx,
            activeUser.id,
            freshDispute.id,
            snapshots,
          );
          restoredLikeIds = reversal.restoredLikeIds;
          restoredMatchIds = reversal.restoredMatchIds;
          likesRestoredCount = reversal.restoredLikeIds.length;
          matchesRestoredCount = reversal.restoredMatchIds.length;
          creditsRestored += reversal.fallbackCreditsGranted;

          await this.recordOrderEvent(tx, {
            paymentOrderId: order.id,
            eventType: PaymentOrderEventType.LIKES_RESTORED,
            actorType,
            actorId: actorId ?? null,
            disputeId: freshDispute.id,
            creditsDelta:
              reversal.fallbackCreditsGranted > 0
                ? reversal.fallbackCreditsGranted
                : null,
            occurredAt,
            metadata: {
              restoredLikeIds: reversal.restoredLikeIds,
              restoredMatchIds: reversal.restoredMatchIds,
              fallbackCreditedLikeIds: reversal.fallbackCreditedLikeIds,
            },
          });
        }

        const canAutoUnhold =
          params.restoreAccountHold !== false &&
          freshDispute.accountHeld &&
          activeUser.status === UserStatus.SUSPENDED &&
          Boolean(
            activeUser.statusReason?.startsWith(DISPUTE_HOLD_REASON_PREFIX),
          );

        if (canAutoUnhold) {
          const blockingDisputeCount = await tx.paymentDispute.count({
            where: {
              userId: activeUser.id,
              id: { not: freshDispute.id },
              status: { in: [DisputeStatus.OPEN, DisputeStatus.LOST] },
            },
          });

          if (blockingDisputeCount === 0) {
            await tx.user.update({
              where: { id: activeUser.id },
              data: {
                status: UserStatus.ACTIVE,
                suspendedUntil: null,
                statusReason: null,
              },
            });
            accountRestored = true;

            await this.recordOrderEvent(tx, {
              paymentOrderId: order.id,
              eventType: PaymentOrderEventType.ACCOUNT_RESTORED,
              disputeId: freshDispute.id,
              occurredAt,
              metadata: { userId: activeUser.id, reason: 'DISPUTE_WON' },
            });
          }
        }
      }

      enqueuePostCommit(tx, () => {
        if (order.userId) {
          this.emitAuditLog({
            actionType:
              resolutionSource === PaymentResolutionSource.ADMIN
                ? AuditActionType.ADMIN_DISPUTE_RESOLVED
                : AuditActionType.PAYMENT_DISPUTE_RESOLVED,
            userId: order.userId,
            resourceId: freshDispute.id,
            actorType:
              resolutionSource === PaymentResolutionSource.ADMIN
                ? AuditActorType.ADMIN
                : AuditActorType.SYSTEM,
            metadata: {
              orderId: order.id,
              gateway,
              gatewayDisputeId,
              outcome: targetDisputeStatus,
              resolutionSource,
              actorType,
              ...(reason ? { adminReason: reason } : {}),
              creditsRestored,
              likesRestoredCount,
              matchesRestoredCount,
              accountRestored,
            },
          });

          for (const restoredLikeId of restoredLikeIds) {
            this.emitAuditLog({
              actionType: AuditActionType.LIKE_RESTORED,
              userId: order.userId,
              resourceId: restoredLikeId,
              actorType: AuditActorType.SYSTEM,
              metadata: { reason: 'DISPUTE_WON', disputeId: freshDispute.id },
            });
          }

          for (const restoredMatchId of restoredMatchIds) {
            this.emitAuditLog({
              actionType: AuditActionType.MATCH_RESTORED,
              userId: order.userId,
              resourceId: restoredMatchId,
              actorType: AuditActorType.SYSTEM,
              metadata: { reason: 'DISPUTE_WON', disputeId: freshDispute.id },
            });
          }

          if (accountRestored) {
            this.emitAuditLog({
              actionType: AuditActionType.USER_MODERATION_UPDATED,
              userId: order.userId,
              resourceId: order.userId,
              actorType: AuditActorType.SYSTEM,
              metadata: {
                status: UserStatus.ACTIVE,
                disputeId: freshDispute.id,
                reason: 'DISPUTE_WON',
              },
            });
          }
        }

        this.eventEmitter.emit(
          PAYMENT_DISPUTE_RESOLVED_EVENT,
          new PaymentDisputeResolvedEvent(
            order.userId,
            order.id,
            freshDispute.id,
            targetDisputeStatus,
            creditsRestored,
            likesRestoredCount,
            matchesRestoredCount,
            accountRestored,
          ),
        );

        this.logger.event(LOG_EVENT.PAYMENT_DISPUTE_RESOLVED, {
          ...ctx,
          orderId: order.id,
          userId: order.userId,
          disputeId: freshDispute.id,
          outcome: targetDisputeStatus,
          creditsRestored,
          likesRestoredCount,
          matchesRestoredCount,
          accountRestored,
        });
      });
    });
  }

  /**
   * Batch-voids up to `shortfall` active likes attributable to the disputed
   * purchase and dissolves any linked `ACTIVE` matches in batched SQL updates.
   */
  private async voidLikesAndMatchesForDispute(
    tx: Prisma.TransactionClient,
    userId: string,
    candidates: Array<{ likeId: string; amount: number }>,
    shortfall: number,
    now: Date,
  ): Promise<{
    voidedLikeIds: string[];
    voidedMatchIds: string[];
    snapshots: VoidedLikeSnapshot[];
  }> {
    if (candidates.length === 0 || shortfall <= 0) {
      return { voidedLikeIds: [], voidedMatchIds: [], snapshots: [] };
    }

    const candidateLikeIds = candidates.map((c) => c.likeId);
    const activeLikes = await tx.like.findMany({
      where: {
        id: { in: candidateLikeIds },
        senderUserId: userId,
        deletedAt: null,
        status: { in: [LikeStatus.PENDING, LikeStatus.MATCHED] },
      },
      select: {
        id: true,
        status: true,
        matchAsLikeOne: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
            likeTwoId: true,
            userTwoId: true,
          },
        },
        matchAsLikeTwo: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
            likeOneId: true,
            userOneId: true,
          },
        },
      },
    });

    const likeById = new Map(activeLikes.map((l) => [l.id, l]));
    const orderedLikes: typeof activeLikes = [];
    let remainingShortfall = shortfall;
    for (const candidate of candidates) {
      if (remainingShortfall <= 0) break;
      const active = likeById.get(candidate.likeId);
      if (!active) continue;
      orderedLikes.push(active);
      remainingShortfall -=
        candidate.amount > 0 ? candidate.amount : LikesConfig.CREDITS_PER_LIKE;
    }

    if (orderedLikes.length === 0) {
      return { voidedLikeIds: [], voidedMatchIds: [], snapshots: [] };
    }

    const voidedLikeIds: string[] = [];
    const voidedMatchIds: string[] = [];
    const counterpartLikeIds: string[] = [];
    const snapshots: VoidedLikeSnapshot[] = [];

    for (const like of orderedLikes) {
      voidedLikeIds.push(like.id);

      const activeMatch =
        like.matchAsLikeOne?.status === MatchStatus.ACTIVE &&
        like.matchAsLikeOne.deletedAt === null
          ? {
              matchId: like.matchAsLikeOne.id,
              counterpartLikeId: like.matchAsLikeOne.likeTwoId,
              counterpartUserId: like.matchAsLikeOne.userTwoId,
            }
          : like.matchAsLikeTwo?.status === MatchStatus.ACTIVE &&
              like.matchAsLikeTwo.deletedAt === null
            ? {
                matchId: like.matchAsLikeTwo.id,
                counterpartLikeId: like.matchAsLikeTwo.likeOneId,
                counterpartUserId: like.matchAsLikeTwo.userOneId,
              }
            : null;

      if (activeMatch) {
        voidedMatchIds.push(activeMatch.matchId);
        counterpartLikeIds.push(activeMatch.counterpartLikeId);
        snapshots.push({
          likeId: like.id,
          previousStatus: like.status,
          matchId: activeMatch.matchId,
          counterpartLikeId: activeMatch.counterpartLikeId,
          counterpartUserId: activeMatch.counterpartUserId,
        });
      } else {
        snapshots.push({
          likeId: like.id,
          previousStatus: like.status,
        });
      }
    }

    const allLikeIdsToVoid = [...voidedLikeIds, ...counterpartLikeIds];
    await tx.like.updateMany({
      where: {
        id: { in: allLikeIdsToVoid },
        deletedAt: null,
        status: { in: [LikeStatus.PENDING, LikeStatus.MATCHED] },
      },
      data: { status: LikeStatus.VOIDED },
    });

    if (voidedMatchIds.length > 0) {
      await tx.match.updateMany({
        where: {
          id: { in: voidedMatchIds },
          status: MatchStatus.ACTIVE,
          deletedAt: null,
        },
        data: { status: MatchStatus.UNMATCHED, deletedAt: now },
      });
    }

    return { voidedLikeIds, voidedMatchIds, snapshots };
  }

  /**
   * Batch-fetches referenced likes, matches, users, and active blocks inside `tx`
   * to revert voided likes and dissolved matches without N+1 queries, falling
   * back to `LikesConfig.CREDITS_PER_LIKE` replacement credit when unsafe.
   */
  private async restoreLikesAndMatchesForWonDispute(
    tx: Prisma.TransactionClient,
    userId: string,
    disputeId: string,
    snapshots: VoidedLikeSnapshot[],
  ): Promise<{
    restoredLikeIds: string[];
    restoredMatchIds: string[];
    fallbackCreditedLikeIds: string[];
    fallbackCreditsGranted: number;
  }> {
    const likeIds = snapshots.map((s) => s.likeId);
    const counterpartLikeIds = snapshots
      .map((s) => s.counterpartLikeId)
      .filter((id): id is string => Boolean(id));
    const matchIds = snapshots
      .map((s) => s.matchId)
      .filter((id): id is string => Boolean(id));
    const counterpartUserIds = snapshots
      .map((s) => s.counterpartUserId)
      .filter((id): id is string => Boolean(id));

    const now = DateUtil.now();
    const [likes, matches, counterpartUsers, blockedPartnerIds] =
      await Promise.all([
        tx.like.findMany({
          where: { id: { in: [...likeIds, ...counterpartLikeIds] } },
          select: { id: true, status: true, deletedAt: true, expiresAt: true },
        }),
        matchIds.length > 0
          ? tx.match.findMany({
              where: { id: { in: matchIds } },
              select: { id: true, status: true },
            })
          : Promise.resolve([]),
        counterpartUserIds.length > 0
          ? tx.user.findMany({
              where: { id: { in: counterpartUserIds } },
              select: { id: true, deletedAt: true },
            })
          : Promise.resolve([]),
        counterpartUserIds.length > 0
          ? this.blocksService.getBlockedPartnerIds(userId, tx)
          : Promise.resolve([]),
      ]);

    const likeMap = new Map(likes.map((l) => [l.id, l]));
    const matchMap = new Map(matches.map((m) => [m.id, m]));
    const userMap = new Map(counterpartUsers.map((u) => [u.id, u]));
    const blockedSet = new Set(blockedPartnerIds);

    const pendingLikeIdsToRestore: string[] = [];
    const matchedLikeIdsToRestore: string[] = [];
    const restoredLikeIds: string[] = [];
    const restoredMatchIds: string[] = [];
    const fallbackCreditedLikeIds: string[] = [];

    for (const snap of snapshots) {
      const like = likeMap.get(snap.likeId);

      if (
        snap.previousStatus === LikeStatus.MATCHED &&
        snap.matchId &&
        snap.counterpartLikeId &&
        snap.counterpartUserId
      ) {
        const match = matchMap.get(snap.matchId);
        const counterpartLike = likeMap.get(snap.counterpartLikeId);
        const counterpartUser = userMap.get(snap.counterpartUserId);
        const isBlocked = blockedSet.has(snap.counterpartUserId);

        const canRestoreMatch =
          like?.status === LikeStatus.VOIDED &&
          like.deletedAt === null &&
          counterpartLike?.status === LikeStatus.VOIDED &&
          counterpartLike.deletedAt === null &&
          match?.status === MatchStatus.UNMATCHED &&
          counterpartUser !== undefined &&
          counterpartUser.deletedAt === null &&
          !isBlocked;

        if (canRestoreMatch) {
          restoredLikeIds.push(snap.likeId);
          restoredMatchIds.push(snap.matchId);
          matchedLikeIdsToRestore.push(snap.likeId, snap.counterpartLikeId);
          continue;
        }
      } else if (
        snap.previousStatus === LikeStatus.PENDING &&
        like?.status === LikeStatus.VOIDED &&
        like.deletedAt === null &&
        (!like.expiresAt || like.expiresAt.getTime() > now.getTime())
      ) {
        restoredLikeIds.push(snap.likeId);
        pendingLikeIdsToRestore.push(snap.likeId);
        continue;
      }

      fallbackCreditedLikeIds.push(snap.likeId);
    }

    if (pendingLikeIdsToRestore.length > 0) {
      await tx.like.updateMany({
        where: {
          id: { in: pendingLikeIdsToRestore },
          status: LikeStatus.VOIDED,
          deletedAt: null,
        },
        data: { status: LikeStatus.PENDING },
      });
    }

    if (restoredMatchIds.length > 0) {
      await tx.match.updateMany({
        where: {
          id: { in: restoredMatchIds },
          status: MatchStatus.UNMATCHED,
        },
        data: { status: MatchStatus.ACTIVE, deletedAt: null },
      });
      await tx.like.updateMany({
        where: {
          id: { in: matchedLikeIdsToRestore },
          status: LikeStatus.VOIDED,
          deletedAt: null,
        },
        data: { status: LikeStatus.MATCHED },
      });
    }

    const fallbackCreditsGranted =
      fallbackCreditedLikeIds.length * LikesConfig.CREDITS_PER_LIKE;
    if (fallbackCreditsGranted > 0) {
      await this.creditsService.restoreCreditsForDisputeWin(
        {
          userId,
          amount: fallbackCreditsGranted,
          referenceId: `${disputeId}:likes`,
        },
        tx,
      );
    }

    return {
      restoredLikeIds,
      restoredMatchIds,
      fallbackCreditedLikeIds,
      fallbackCreditsGranted,
    };
  }

  private resolvePostDisputeOrderStatus(
    currentStatus: PaymentOrderStatus,
    orderAmount: number,
    refunds: Array<{ amount: number }>,
    disputes: Array<{ id: string; status: DisputeStatus }>,
  ): PaymentOrderStatus {
    if (disputes.some((d) => d.status === DisputeStatus.OPEN)) {
      return PaymentOrderStatus.DISPUTED;
    }
    if (disputes.some((d) => d.status === DisputeStatus.LOST)) {
      return PaymentOrderStatus.CHARGED_BACK;
    }
    const refundedTotal = refunds.reduce((sum, r) => sum + r.amount, 0);
    if (refundedTotal >= orderAmount && orderAmount > 0) {
      return PaymentOrderStatus.REFUNDED;
    }
    if (refundedTotal > 0) {
      return PaymentOrderStatus.PARTIALLY_REFUNDED;
    }
    if (currentStatus === PaymentOrderStatus.DISPUTED) {
      return PaymentOrderStatus.PAID;
    }
    return PaymentOrderStatus.PAID;
  }

  private async revokeUserAuthCache(
    userId: string,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.jwtAuthCacheService.revokeAllBefore(userId),
      this.jwtAuthCacheService.revokeUser(userId),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn('Failed to revoke active user JWT cache in Redis', {
          ...ctx,
          targetUserId: userId,
          step: 'revoke_jwt_cache',
          err: serializeError(result.reason),
        });
      }
    }
  }

  private async applyDisputeAccountHoldTx(
    tx: Prisma.TransactionClient,
    activeUser: {
      id: string;
      status: UserStatus;
      suspendedUntil: Date | null;
      statusReason: string | null;
    },
    gatewayDisputeId: string,
    occurredAt: Date,
  ): Promise<{
    accountHeld: boolean;
    shouldRevokeAuthCache: boolean;
    heldUserId: string;
  }> {
    const holdReason = `${DISPUTE_HOLD_REASON_PREFIX} (${gatewayDisputeId})`;
    const hasUnrelatedActiveSuspension =
      activeUser.status === UserStatus.SUSPENDED &&
      (!activeUser.suspendedUntil ||
        activeUser.suspendedUntil.getTime() > occurredAt.getTime()) &&
      !activeUser.statusReason?.startsWith(DISPUTE_HOLD_REASON_PREFIX);

    let accountHeld = false;
    if (!hasUnrelatedActiveSuspension) {
      await tx.user.update({
        where: { id: activeUser.id },
        data: {
          status: UserStatus.SUSPENDED,
          suspendedUntil: null,
          statusReason: holdReason,
        },
      });
      accountHeld = true;
    }

    await tx.userSession.updateMany({
      where: { userId: activeUser.id, revokedAt: null },
      data: { revokedAt: occurredAt },
    });

    return {
      accountHeld,
      shouldRevokeAuthCache: true,
      heldUserId: activeUser.id,
    };
  }

  private emitDisputeOpenedSideEffects(params: {
    ctx: Record<string, unknown>;
    userId: string | null;
    orderId: string;
    gateway: PaymentGateway;
    gatewayDisputeId: string;
    disputeId: string;
    disputedAmount: number;
    currency: string;
    revokedAmount: number;
    voidedLikeIds: string[];
    voidedMatchIds: string[];
    voidedLikeSnapshots: VoidedLikeSnapshot[];
    accountHeld: boolean;
    disputeType?: DisputeType;
    respondBy?: Date | null;
  }): void {
    const {
      ctx,
      userId,
      orderId,
      gateway,
      gatewayDisputeId,
      disputeId,
      disputedAmount,
      currency,
      revokedAmount,
      voidedLikeIds,
      voidedMatchIds,
      voidedLikeSnapshots,
      accountHeld,
      disputeType = DisputeType.CHARGEBACK,
      respondBy = null,
    } = params;

    const affectedCounterpartUserIds = Array.from(
      new Set(
        voidedLikeSnapshots
          .map((s) => s.counterpartUserId)
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (userId) {
      this.emitAuditLog({
        actionType: AuditActionType.PAYMENT_DISPUTED,
        userId,
        resourceId: disputeId,
        actorType: AuditActorType.SYSTEM,
        metadata: {
          orderId,
          gateway,
          gatewayDisputeId,
          disputeType,
          respondBy: respondBy?.toISOString() ?? null,
          amount: disputedAmount,
          creditsRevoked: revokedAmount,
          voidedLikeIds,
          voidedMatchIds,
          affectedCounterpartUserIds,
          accountHeld,
          actorType: PaymentEventActorType.WEBHOOK,
        },
      });

      if (accountHeld) {
        this.emitAuditLog({
          actionType: AuditActionType.USER_MODERATION_UPDATED,
          userId,
          resourceId: userId,
          actorType: AuditActorType.SYSTEM,
          metadata: {
            status: UserStatus.SUSPENDED,
            disputeId,
            gatewayDisputeId,
          },
        });
      }

      for (const snap of voidedLikeSnapshots) {
        this.emitAuditLog({
          actionType: AuditActionType.LIKE_VOIDED,
          userId,
          resourceId: snap.likeId,
          actorType: AuditActorType.SYSTEM,
          metadata: {
            reason: 'CHARGEBACK_DISPUTE',
            disputeId,
            counterpartUserId: snap.counterpartUserId ?? null,
          },
        });
        if (snap.matchId) {
          this.emitAuditLog({
            actionType: AuditActionType.MATCH_UNMATCHED,
            userId,
            resourceId: snap.matchId,
            actorType: AuditActorType.SYSTEM,
            metadata: {
              reason: 'CHARGEBACK_DISPUTE',
              disputeId,
              counterpartUserId: snap.counterpartUserId ?? null,
            },
          });
        }
        if (snap.counterpartUserId && snap.counterpartLikeId) {
          this.emitAuditLog({
            actionType: AuditActionType.LIKE_VOIDED,
            userId: snap.counterpartUserId,
            resourceId: snap.counterpartLikeId,
            actorType: AuditActorType.SYSTEM,
            metadata: {
              reason: 'COUNTERPART_CHARGEBACK_DISPUTE',
              disputeId,
            },
          });
        }
      }
    }

    this.eventEmitter.emit(
      PAYMENT_DISPUTED_EVENT,
      new PaymentDisputedEvent(
        userId,
        orderId,
        disputeId,
        gatewayDisputeId,
        disputedAmount,
        currency,
        revokedAmount,
        voidedLikeIds.length,
        voidedMatchIds.length,
        accountHeld,
        disputeType,
        respondBy,
        affectedCounterpartUserIds,
      ),
    );

    this.logger.event(LOG_EVENT.PAYMENT_DISPUTED, {
      ...ctx,
      orderId,
      userId,
      disputeId,
      creditsRevoked: revokedAmount,
      likesVoidedCount: voidedLikeIds.length,
      matchesVoidedCount: voidedMatchIds.length,
      accountHeld,
    });
  }

  /**
   * Records a `WON` dispute directly when the gateway delivers the `WON`
   * notification without a prior `OPEN` event, avoiding transient user holds,
   * session revocations, or like/match churn for genuine customers.
   */
  private async recordOutOfOrderWonDispute(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      gatewayPaymentId,
      gatewayOrderId,
      gatewayEventId,
      amount,
      currency,
      reason,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const orderId = await this.transactionsService.findOrderIdByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!orderId) {
      this.logger.warn(
        'Out-of-order WON dispute webhook: matching PaymentOrder not found — skipping',
        { ...ctx, step: 'resolve_won_dispute_order' },
      );
      return;
    }

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        await lockPaymentOrderForUpdate(tx, orderId);

        const existingInTx = await tx.paymentDispute.findUnique({
          where: {
            gateway_gatewayDisputeId: { gateway, gatewayDisputeId },
          },
          select: { id: true },
        });
        if (existingInTx) {
          return;
        }

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: orderId },
          select: {
            id: true,
            userId: true,
            planId: true,
            amount: true,
            currency: true,
            countryCode: true,
            status: true,
            gatewayOrderId: true,
            createdAt: true,
          },
        });

        if (!lockedOrder) {
          return;
        }

        if (lockedOrder.status === PaymentOrderStatus.PENDING) {
          const ageMs =
            DateUtil.now().getTime() - lockedOrder.createdAt.getTime();
          if (ageMs < PENDING_ORDER_RETRY_WINDOW_MS) {
            throw new PaymentOrderNotReadyException(orderId);
          }
          return;
        }

        const disputedAmount =
          amount && amount > 0
            ? Math.min(Math.round(amount), lockedOrder.amount)
            : lockedOrder.amount;
        const normalizedCurrency = (
          currency ?? lockedOrder.currency
        ).toUpperCase();

        // Recorded with FAILED status so won out-of-order disputes preserve
        // gateway idempotency without subtracting from net revenue reports.
        const chargebackTx = await this.transactionsService.record(
          {
            userId: lockedOrder.userId ?? undefined,
            gateway,
            gatewayTransactionId: gatewayDisputeId,
            gatewayEventId:
              gatewayEventId ?? gatewayOrderId ?? lockedOrder.gatewayOrderId,
            type: TransactionType.CHARGEBACK,
            status: TransactionStatus.FAILED,
            environment,
            channel: TransactionChannel.WEB,
            productId: lockedOrder.planId,
            creditsGranted: 0,
            amount: internalAmountToMajorDecimal(
              disputedAmount,
              normalizedCurrency,
            ),
            currency: normalizedCurrency,
            countryCode: lockedOrder.countryCode,
            occurredAt: occurredAt.toISOString(),
            rawPayload,
          },
          tx,
        );

        const sanitizedPayload = rawPayload
          ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
          : Prisma.DbNull;

        const disputeRow = await tx.paymentDispute.create({
          data: {
            paymentOrderId: lockedOrder.id,
            userId: lockedOrder.userId,
            chargebackTransactionId: chargebackTx.id,
            gateway,
            gatewayDisputeId,
            disputeType: params.disputeType ?? DisputeType.CHARGEBACK,
            status: DisputeStatus.WON,
            gatewayStatus: params.gatewayStatus?.slice(0, 64) ?? null,
            paymentMethod: params.paymentMethod?.slice(0, 32) ?? null,
            amount: disputedAmount,
            feeAmount: params.feeAmount ?? null,
            currency: normalizedCurrency,
            reason: reason?.slice(0, 255) ?? null,
            creditsRequested: 0,
            creditsRevoked: 0,
            likesVoidedCount: 0,
            voidedLikeIds: [],
            voidedMatchIds: [],
            accountHeld: false,
            openedAt: occurredAt,
            respondBy: params.respondBy ?? null,
            closedAt: occurredAt,
            resolutionSource: PaymentResolutionSource.WEBHOOK,
            resolvedBy: actorId ?? 'webhook',
            rawPayload: sanitizedPayload,
          },
        });

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.DISPUTE_WON,
          actorType,
          actorId: actorId ?? null,
          previousStatus: lockedOrder.status,
          newStatus: lockedOrder.status,
          transactionId: chargebackTx.id,
          disputeId: disputeRow.id,
          gatewayEventId: gatewayEventId ?? gatewayDisputeId,
          amount: disputedAmount,
          occurredAt,
          metadata: {
            gatewayDisputeId,
            outcome: DisputeStatus.WON,
            outOfOrder: true,
          },
        });

        enqueuePostCommit(tx, () => {
          if (lockedOrder.userId) {
            this.emitAuditLog({
              actionType: AuditActionType.PAYMENT_DISPUTE_RESOLVED,
              userId: lockedOrder.userId,
              resourceId: disputeRow.id,
              actorType: AuditActorType.SYSTEM,
              metadata: {
                orderId: lockedOrder.id,
                gateway,
                gatewayDisputeId,
                outcome: DisputeStatus.WON,
                outOfOrder: true,
              },
            });
          }

          this.eventEmitter.emit(
            PAYMENT_DISPUTE_RESOLVED_EVENT,
            new PaymentDisputeResolvedEvent(
              lockedOrder.userId,
              lockedOrder.id,
              disputeRow.id,
              DisputeStatus.WON,
              0,
              0,
              0,
              false,
            ),
          );

          this.logger.event(LOG_EVENT.PAYMENT_DISPUTE_RESOLVED, {
            ...ctx,
            orderId: lockedOrder.id,
            userId: lockedOrder.userId,
            disputeId: disputeRow.id,
            outcome: DisputeStatus.WON,
            outOfOrder: true,
          });
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Out-of-order WON dispute already recorded — idempotent skip',
          ctx,
        );
        return;
      }
      this.logger.error('Failed to record out-of-order WON dispute', {
        ...ctx,
        step: 'record_out_of_order_won_dispute',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Records a pre-dispute inquiry / retrieval request (`warning_needs_response`)
   * without suspending the user, revoking sessions, clawing back credits, or
   * voiding likes/matches. Emits an ops alert event so support can respond in time.
   */
  private async handleInquiryOpened(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      gatewayPaymentId,
      gatewayOrderId,
      gatewayEventId,
      amount,
      currency,
      reason,
      gatewayStatus,
      paymentMethod,
      respondBy,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const existing = await this.prisma.paymentDispute.findUnique({
      where: { gateway_gatewayDisputeId: { gateway, gatewayDisputeId } },
      select: { id: true },
    });
    if (existing) {
      this.logger.debug('Inquiry already recorded — idempotent skip', ctx);
      return;
    }

    const orderId = await this.transactionsService.findOrderIdByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );
    if (!orderId) {
      this.logger.warn(
        'Inquiry webhook: matching PaymentOrder not found — skipping',
        ctx,
      );
      return;
    }

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        await lockPaymentOrderForUpdate(tx, orderId);

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: orderId },
          select: {
            id: true,
            userId: true,
            amount: true,
            currency: true,
            status: true,
            createdAt: true,
          },
        });
        if (!lockedOrder) {
          return;
        }
        if (lockedOrder.status === PaymentOrderStatus.PENDING) {
          const ageMs =
            DateUtil.now().getTime() - lockedOrder.createdAt.getTime();
          if (ageMs < PENDING_ORDER_RETRY_WINDOW_MS) {
            throw new PaymentOrderNotReadyException(orderId);
          }
          return;
        }

        const disputedAmount =
          amount && amount > 0
            ? Math.min(Math.round(amount), lockedOrder.amount)
            : lockedOrder.amount;
        const normalizedCurrency = (
          currency ?? lockedOrder.currency
        ).toUpperCase();
        const sanitizedPayload = rawPayload
          ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
          : Prisma.DbNull;

        const disputeRow = await tx.paymentDispute.create({
          data: {
            paymentOrderId: lockedOrder.id,
            userId: lockedOrder.userId,
            gateway,
            gatewayDisputeId,
            disputeType: DisputeType.INQUIRY,
            status: DisputeStatus.OPEN,
            gatewayStatus: gatewayStatus?.slice(0, 64) ?? null,
            paymentMethod: paymentMethod?.slice(0, 32) ?? null,
            amount: disputedAmount,
            currency: normalizedCurrency,
            reason: reason?.slice(0, 255) ?? null,
            creditsRequested: 0,
            creditsRevoked: 0,
            likesVoidedCount: 0,
            voidedLikeIds: [],
            voidedMatchIds: [],
            accountHeld: false,
            openedAt: occurredAt,
            respondBy: respondBy ?? null,
            rawPayload: sanitizedPayload,
          },
        });

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.INQUIRY_OPENED,
          actorType,
          actorId: actorId ?? null,
          previousStatus: lockedOrder.status,
          newStatus: lockedOrder.status,
          disputeId: disputeRow.id,
          gatewayEventId: gatewayEventId ?? gatewayDisputeId,
          amount: disputedAmount,
          occurredAt,
          metadata: {
            gatewayDisputeId,
            gatewayStatus: gatewayStatus ?? null,
            paymentMethod: paymentMethod ?? null,
            respondBy: respondBy?.toISOString() ?? null,
            reason: reason ?? null,
          },
        });

        enqueuePostCommit(tx, () => {
          if (lockedOrder.userId) {
            this.emitAuditLog({
              actionType: AuditActionType.PAYMENT_INQUIRY_OPENED,
              userId: lockedOrder.userId,
              resourceId: disputeRow.id,
              actorType: AuditActorType.SYSTEM,
              metadata: {
                orderId: lockedOrder.id,
                gateway,
                gatewayDisputeId,
                amount: disputedAmount,
                respondBy: respondBy?.toISOString() ?? null,
              },
            });
          }

          this.eventEmitter.emit(
            PAYMENT_DISPUTED_EVENT,
            new PaymentDisputedEvent(
              lockedOrder.userId,
              lockedOrder.id,
              disputeRow.id,
              gatewayDisputeId,
              disputedAmount,
              normalizedCurrency,
              0,
              0,
              0,
              false,
              DisputeType.INQUIRY,
              respondBy ?? null,
              [],
            ),
          );

          this.logger.event(LOG_EVENT.PAYMENT_INQUIRY_OPENED, {
            ...ctx,
            orderId: lockedOrder.id,
            userId: lockedOrder.userId,
            disputeId: disputeRow.id,
            respondBy: respondBy?.toISOString() ?? null,
          });
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Inquiry webhook: concurrent redelivery already recorded',
          ctx,
        );
        return;
      }
      throw error;
    }
  }

  /**
   * Updates status/SLA metadata for an existing dispute or inquiry, escalating
   * an `INQUIRY` into a formal `CHARGEBACK` (hold + clawback + void) if the
   * gateway reports escalation.
   */
  private async handleDisputeUpdated(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      gatewayEventId,
      gatewayStatus,
      paymentMethod,
      respondBy,
      disputeType,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const existing = await this.prisma.paymentDispute.findUnique({
      where: { gateway_gatewayDisputeId: { gateway, gatewayDisputeId } },
      select: {
        id: true,
        paymentOrderId: true,
        status: true,
        disputeType: true,
        userId: true,
        amount: true,
        currency: true,
      },
    });

    if (!existing) {
      if (disputeType === DisputeType.INQUIRY) {
        await this.handleInquiryOpened(
          { ...params, action: 'INQUIRY_OPEN' },
          ctx,
        );
        return;
      }
      await this.handleDisputeOpened({ ...params, action: 'OPEN' }, ctx);
      return;
    }

    if (existing.status !== DisputeStatus.OPEN) {
      this.logger.debug('Dispute update ignored — already in terminal status', {
        ...ctx,
        currentStatus: existing.status,
      });
      return;
    }

    const escalatingFromInquiry =
      existing.disputeType === DisputeType.INQUIRY &&
      disputeType !== undefined &&
      disputeType !== DisputeType.INQUIRY;

    let shouldRevokeAuthCache = false;
    let heldUserId: string | null = null;

    await runInTransactionWithPostCommit(this.prisma, async (tx) => {
      await lockPaymentOrderForUpdate(tx, existing.paymentOrderId);

      const freshDispute = await tx.paymentDispute.findUnique({
        where: { id: existing.id },
        include: {
          paymentOrder: {
            include: {
              plan: { select: { id: true, creditsGranted: true } },
              refunds: { select: { id: true, creditsRevoked: true } },
              disputes: {
                select: { id: true, status: true, creditsRevoked: true },
              },
              user: {
                select: {
                  id: true,
                  status: true,
                  suspendedUntil: true,
                  statusReason: true,
                  deletedAt: true,
                },
              },
            },
          },
        },
      });

      if (!freshDispute || freshDispute.status !== DisputeStatus.OPEN) {
        return;
      }

      const order = freshDispute.paymentOrder;

      if (
        escalatingFromInquiry &&
        freshDispute.disputeType === DisputeType.INQUIRY
      ) {
        const clawback = await this.executeChargebackClawbackAndHoldTx({
          tx,
          order,
          disputedAmount: freshDispute.amount,
          normalizedCurrency: freshDispute.currency,
          gateway,
          gatewayDisputeId,
          gatewayEventId: gatewayEventId ?? order.gatewayOrderId,
          occurredAt,
          rawPayload,
          excludeDisputeId: freshDispute.id,
        });
        shouldRevokeAuthCache = clawback.shouldRevokeAuthCache;
        heldUserId = clawback.heldUserId;

        await tx.paymentDispute.update({
          where: { id: freshDispute.id },
          data: {
            disputeType: DisputeType.CHARGEBACK,
            chargebackTransactionId: clawback.chargebackTx.id,
            ...(gatewayStatus
              ? { gatewayStatus: gatewayStatus.slice(0, 64) }
              : {}),
            ...(paymentMethod
              ? { paymentMethod: paymentMethod.slice(0, 32) }
              : {}),
            ...(respondBy ? { respondBy } : {}),
            creditsRequested: clawback.creditsRequested,
            creditsRevoked: clawback.revokedAmount,
            likesVoidedCount: clawback.voidedLikeIds.length,
            voidedLikeIds: clawback.voidedLikeIds,
            voidedMatchIds: clawback.voidedMatchIds,
            voidedLikeSnapshots:
              clawback.voidedLikeSnapshots.length > 0
                ? (clawback.voidedLikeSnapshots as unknown as Prisma.InputJsonValue)
                : Prisma.DbNull,
            accountHeld: clawback.accountHeld,
          },
        });

        await tx.paymentOrder.update({
          where: { id: order.id },
          data: { status: PaymentOrderStatus.DISPUTED },
        });

        if (order.transactionId) {
          await tx.transaction.update({
            where: { id: order.transactionId },
            data: { status: TransactionStatus.DISPUTED },
          });
        }

        await this.recordOrderEvent(tx, {
          paymentOrderId: order.id,
          eventType: PaymentOrderEventType.DISPUTE_OPENED,
          actorType,
          actorId: actorId ?? null,
          previousStatus: order.status,
          newStatus: PaymentOrderStatus.DISPUTED,
          transactionId: clawback.chargebackTx.id,
          disputeId: freshDispute.id,
          gatewayEventId: gatewayEventId ?? gatewayDisputeId,
          amount: freshDispute.amount,
          occurredAt,
          metadata: {
            escalatedFromInquiry: true,
            gatewayStatus: gatewayStatus ?? null,
            creditsRequested: clawback.creditsRequested,
          },
        });

        await this.recordChargebackClawbackEventsTx({
          tx,
          paymentOrderId: order.id,
          disputeId: freshDispute.id,
          chargebackTransactionId: clawback.chargebackTx.id,
          gatewayDisputeId,
          actorType,
          actorId: actorId ?? null,
          occurredAt,
          clawback,
        });

        enqueuePostCommit(tx, () =>
          this.emitDisputeOpenedSideEffects({
            ctx,
            userId: order.userId,
            orderId: order.id,
            gateway,
            gatewayDisputeId,
            disputeId: freshDispute.id,
            disputedAmount: freshDispute.amount,
            currency: freshDispute.currency,
            revokedAmount: clawback.revokedAmount,
            voidedLikeIds: clawback.voidedLikeIds,
            voidedMatchIds: clawback.voidedMatchIds,
            voidedLikeSnapshots: clawback.voidedLikeSnapshots,
            accountHeld: clawback.accountHeld,
            disputeType: DisputeType.CHARGEBACK,
            respondBy: respondBy ?? freshDispute.respondBy ?? null,
          }),
        );
        return;
      }

      await tx.paymentDispute.update({
        where: { id: freshDispute.id },
        data: {
          ...(gatewayStatus
            ? { gatewayStatus: gatewayStatus.slice(0, 64) }
            : {}),
          ...(paymentMethod
            ? { paymentMethod: paymentMethod.slice(0, 32) }
            : {}),
          ...(respondBy ? { respondBy } : {}),
        },
      });

      await this.recordOrderEvent(tx, {
        paymentOrderId: order.id,
        eventType: PaymentOrderEventType.DISPUTE_UPDATED,
        actorType,
        actorId: actorId ?? null,
        disputeId: freshDispute.id,
        gatewayEventId: gatewayEventId ?? gatewayDisputeId,
        occurredAt,
        metadata: {
          gatewayStatus: gatewayStatus ?? null,
          respondBy: respondBy?.toISOString() ?? null,
        },
      });
    });

    if (shouldRevokeAuthCache && heldUserId) {
      await this.revokeUserAuthCache(heldUserId, ctx);
    }
  }

  /**
   * Closes an `INQUIRY` (`warning_closed`) cleanly with zero credit, like, or
   * account-status disruption.
   */
  private async handleInquiryClosed(
    params: ProcessDisputeParams,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const {
      gateway,
      gatewayDisputeId,
      gatewayEventId,
      gatewayStatus,
      actorType = PaymentEventActorType.WEBHOOK,
      actorId,
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const existing = await this.prisma.paymentDispute.findUnique({
      where: { gateway_gatewayDisputeId: { gateway, gatewayDisputeId } },
      select: { id: true, paymentOrderId: true, status: true, userId: true },
    });

    if (!existing) {
      this.logger.debug(
        'Inquiry closed received with no prior inquiry row — skipping',
        ctx,
      );
      return;
    }

    if (existing.status !== DisputeStatus.OPEN) {
      return;
    }

    await runInTransactionWithPostCommit(this.prisma, async (tx) => {
      await lockPaymentOrderForUpdate(tx, existing.paymentOrderId);

      const freshDispute = await tx.paymentDispute.findUnique({
        where: { id: existing.id },
        select: { id: true, status: true, rawPayload: true, userId: true },
      });
      if (!freshDispute || freshDispute.status !== DisputeStatus.OPEN) {
        return;
      }

      const sanitizedPayload = rawPayload
        ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
        : undefined;
      const mergedPayload =
        sanitizedPayload !== undefined
          ? ({
              opened: freshDispute.rawPayload ?? null,
              closed: sanitizedPayload,
            } as Prisma.InputJsonValue)
          : undefined;

      await tx.paymentDispute.update({
        where: { id: freshDispute.id },
        data: {
          status: DisputeStatus.CLOSED,
          gatewayStatus: gatewayStatus?.slice(0, 64) ?? 'warning_closed',
          closedAt: occurredAt,
          resolutionSource: PaymentResolutionSource.WEBHOOK,
          resolvedBy: actorId ?? 'webhook',
          ...(mergedPayload ? { rawPayload: mergedPayload } : {}),
        },
      });

      await this.recordOrderEvent(tx, {
        paymentOrderId: existing.paymentOrderId,
        eventType: PaymentOrderEventType.INQUIRY_CLOSED,
        actorType,
        actorId: actorId ?? null,
        disputeId: freshDispute.id,
        gatewayEventId: gatewayEventId ?? gatewayDisputeId,
        occurredAt,
        metadata: {
          gatewayDisputeId,
          gatewayStatus: gatewayStatus ?? 'warning_closed',
        },
      });

      enqueuePostCommit(tx, () => {
        if (freshDispute.userId) {
          this.emitAuditLog({
            actionType: AuditActionType.PAYMENT_INQUIRY_CLOSED,
            userId: freshDispute.userId,
            resourceId: freshDispute.id,
            actorType: AuditActorType.SYSTEM,
            metadata: {
              orderId: existing.paymentOrderId,
              gateway,
              gatewayDisputeId,
            },
          });
        }
        this.logger.event(LOG_EVENT.PAYMENT_INQUIRY_CLOSED, {
          ...ctx,
          orderId: existing.paymentOrderId,
          disputeId: freshDispute.id,
        });
      });
    });
  }

  /**
   * Allows an authorized administrator to manually resolve an `OPEN` formal dispute
   * (`WON` or `LOST`) with full `PaymentOrderEvent` and audit attribution.
   */
  async resolveDisputeByAdmin(params: {
    disputeId: string;
    outcome: typeof DisputeStatus.WON | typeof DisputeStatus.LOST;
    reason: string;
    gatewayNote?: string;
    restoreAccountHold?: boolean;
    adminActorId: string;
  }): Promise<{
    disputeId: string;
    status: typeof DisputeStatus.WON | typeof DisputeStatus.LOST;
  }> {
    const dispute = await this.prisma.paymentDispute.findUnique({
      where: { id: params.disputeId },
      select: {
        id: true,
        gateway: true,
        gatewayDisputeId: true,
        disputeType: true,
        status: true,
      },
    });

    if (!dispute) {
      throw new PaymentDisputeNotFoundException(params.disputeId);
    }

    if (dispute.disputeType === DisputeType.INQUIRY) {
      throw new BadRequestException(
        'Pre-dispute inquiries cannot be resolved as WON or LOST',
      );
    }

    if (dispute.status !== DisputeStatus.OPEN) {
      throw new PaymentDisputeAlreadyResolvedException(
        params.disputeId,
        dispute.status,
      );
    }

    await this.handleDisputeClosed(
      {
        gateway: dispute.gateway,
        gatewayDisputeId: dispute.gatewayDisputeId,
        action: params.outcome === DisputeStatus.WON ? 'WON' : 'LOST',
        gatewayStatus: params.gatewayNote
          ? `ADMIN_${params.outcome}: ${params.gatewayNote.slice(0, 48)}`
          : `ADMIN_${params.outcome}`,
        reason: params.reason,
        resolutionSource: PaymentResolutionSource.ADMIN,
        actorType: PaymentEventActorType.ADMIN,
        actorId: params.adminActorId,
        restoreAccountHold: params.restoreAccountHold,
        occurredAt: DateUtil.now(),
      },
      {
        step: 'admin_resolve_dispute',
        disputeId: dispute.id,
        adminActorId: params.adminActorId,
      },
    );

    return { disputeId: dispute.id, status: params.outcome };
  }

  /**
   * Lifts a dispute-induced `SUSPENDED` hold cleanly with a mandatory reason
   * and writes an immutable `ADMIN_HOLD_LIFTED` timeline entry. Only clears
   * suspensions caused by a payment dispute hold so unrelated moderation
   * suspensions are never accidentally bypassed.
   */
  async liftDisputeHoldByAdmin(params: {
    disputeId: string;
    reason: string;
    adminActorId: string;
  }): Promise<{ disputeId: string; accountRestored: boolean }> {
    const dispute = await this.prisma.paymentDispute.findUnique({
      where: { id: params.disputeId },
      select: {
        id: true,
        paymentOrderId: true,
        userId: true,
        accountHeld: true,
      },
    });

    if (!dispute) {
      throw new PaymentDisputeNotFoundException(params.disputeId);
    }

    let accountRestored = false;
    const now = DateUtil.now();

    await runInTransactionWithPostCommit(this.prisma, async (tx) => {
      await lockPaymentOrderForUpdate(tx, dispute.paymentOrderId);

      if (dispute.userId && dispute.accountHeld) {
        const user = await tx.user.findUnique({
          where: { id: dispute.userId },
          select: {
            id: true,
            status: true,
            statusReason: true,
            deletedAt: true,
          },
        });

        if (
          user &&
          !user.deletedAt &&
          user.status === UserStatus.SUSPENDED &&
          Boolean(user.statusReason?.startsWith(DISPUTE_HOLD_REASON_PREFIX))
        ) {
          await tx.user.update({
            where: { id: user.id },
            data: {
              status: UserStatus.ACTIVE,
              suspendedUntil: null,
              statusReason: null,
            },
          });
          accountRestored = true;
        }
      }

      await this.recordOrderEvent(tx, {
        paymentOrderId: dispute.paymentOrderId,
        eventType: PaymentOrderEventType.ADMIN_HOLD_LIFTED,
        actorType: PaymentEventActorType.ADMIN,
        actorId: params.adminActorId,
        disputeId: dispute.id,
        occurredAt: now,
        metadata: {
          reason: params.reason,
          accountRestored,
          userId: dispute.userId,
        },
      });

      enqueuePostCommit(tx, () => {
        if (dispute.userId) {
          this.emitAuditLog({
            actionType: AuditActionType.ADMIN_DISPUTE_HOLD_LIFTED,
            userId: dispute.userId,
            resourceId: dispute.id,
            actorType: AuditActorType.ADMIN,
            actorId: params.adminActorId,
            metadata: {
              orderId: dispute.paymentOrderId,
              reason: params.reason,
              accountRestored,
              actorId: params.adminActorId,
            },
          });
        }
      });
    });

    return { disputeId: dispute.id, accountRestored };
  }

  /**
   * Shared transactional clawback + account-hold worker invoked when a formal
   * dispute opens directly or when an `INQUIRY` escalates to a `CHARGEBACK`.
   */
  private async executeChargebackClawbackAndHoldTx(params: {
    tx: Prisma.TransactionClient;
    order: {
      id: string;
      userId: string | null;
      planId: string;
      amount: number;
      countryCode: string;
      gatewayOrderId: string;
      transactionId: string | null;
      plan: { id: string; creditsGranted: number };
      refunds: Array<{ id: string; creditsRevoked: number }>;
      disputes: Array<{
        id: string;
        status: DisputeStatus;
        creditsRevoked: number;
      }>;
      user: {
        id: string;
        status: UserStatus;
        suspendedUntil: Date | null;
        statusReason: string | null;
        deletedAt: Date | null;
      } | null;
    };
    disputedAmount: number;
    normalizedCurrency: string;
    gateway: PaymentGateway;
    gatewayDisputeId: string;
    gatewayEventId: string;
    occurredAt: Date;
    rawPayload?: Record<string, unknown>;
    excludeDisputeId?: string;
  }): Promise<{
    chargebackTx: { id: string };
    creditsRequested: number;
    revokedAmount: number;
    voidedLikeIds: string[];
    voidedMatchIds: string[];
    voidedLikeSnapshots: VoidedLikeSnapshot[];
    accountHeld: boolean;
    shouldRevokeAuthCache: boolean;
    heldUserId: string | null;
  }> {
    const {
      tx,
      order,
      disputedAmount,
      normalizedCurrency,
      gateway,
      gatewayDisputeId,
      gatewayEventId,
      occurredAt,
      rawPayload,
      excludeDisputeId,
    } = params;

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    const chargebackTx = await this.transactionsService.record(
      {
        userId: order.userId ?? undefined,
        gateway,
        gatewayTransactionId: gatewayDisputeId,
        gatewayEventId,
        type: TransactionType.CHARGEBACK,
        status: TransactionStatus.COMPLETED,
        environment,
        channel: TransactionChannel.WEB,
        productId: order.planId,
        creditsGranted: 0,
        amount: internalAmountToMajorDecimal(
          disputedAmount,
          normalizedCurrency,
        ),
        currency: normalizedCurrency,
        countryCode: order.countryCode,
        occurredAt: occurredAt.toISOString(),
        rawPayload,
      },
      tx,
    );

    const alreadyRevoked =
      order.refunds.reduce((sum, r) => sum + r.creditsRevoked, 0) +
      order.disputes
        .filter(
          (d) => d.id !== excludeDisputeId && d.status !== DisputeStatus.WON,
        )
        .reduce((sum, d) => sum + d.creditsRevoked, 0);
    const remainingRevocable = Math.max(
      0,
      order.plan.creditsGranted - alreadyRevoked,
    );
    const proportionalCredits =
      order.amount > 0
        ? Math.floor(
            order.plan.creditsGranted * (disputedAmount / order.amount),
          )
        : order.plan.creditsGranted;
    const creditsRequested = Math.min(
      remainingRevocable,
      Math.max(0, proportionalCredits),
    );

    let revokedAmount = 0;
    let voidedLikeIds: string[] = [];
    let voidedMatchIds: string[] = [];
    let voidedLikeSnapshots: VoidedLikeSnapshot[] = [];
    let accountHeld = false;
    let shouldRevokeAuthCache = false;
    let heldUserId: string | null = null;

    const activeUser = order.user && !order.user.deletedAt ? order.user : null;

    if (activeUser && creditsRequested > 0) {
      const revokeResult =
        await this.creditsService.revokeCreditsForPaymentEvent(
          {
            userId: activeUser.id,
            maxAmount: creditsRequested,
            source: CreditSource.CHARGEBACK,
            referenceId: chargebackTx.id,
            ...(order.transactionId
              ? { purchaseTransactionId: order.transactionId }
              : {}),
          },
          tx,
        );
      revokedAmount = revokeResult.revokedAmount;

      const candidates =
        revokeResult.candidateVoidLikes &&
        revokeResult.candidateVoidLikes.length > 0
          ? revokeResult.candidateVoidLikes
          : revokeResult.candidateVoidLikeIds.map((likeId) => ({
              likeId,
              amount: LikesConfig.CREDITS_PER_LIKE,
            }));

      if (candidates.length > 0) {
        const voided = await this.voidLikesAndMatchesForDispute(
          tx,
          activeUser.id,
          candidates,
          revokeResult.shortfall,
          occurredAt,
        );
        voidedLikeIds = voided.voidedLikeIds;
        voidedMatchIds = voided.voidedMatchIds;
        voidedLikeSnapshots = voided.snapshots;
      }
    }

    if (activeUser && activeUser.status !== UserStatus.BANNED) {
      const holdOutcome = await this.applyDisputeAccountHoldTx(
        tx,
        activeUser,
        gatewayDisputeId,
        occurredAt,
      );
      accountHeld = holdOutcome.accountHeld;
      shouldRevokeAuthCache = holdOutcome.shouldRevokeAuthCache;
      heldUserId = holdOutcome.heldUserId;
    }

    return {
      chargebackTx,
      creditsRequested,
      revokedAmount,
      voidedLikeIds,
      voidedMatchIds,
      voidedLikeSnapshots,
      accountHeld,
      shouldRevokeAuthCache,
      heldUserId,
    };
  }

  /**
   * Emits the secondary `PaymentOrderEvent` rows (`CREDITS_REVOKED`,
   * `LIKES_VOIDED`, `ACCOUNT_SUSPENDED`) for a chargeback clawback.
   */
  private async recordChargebackClawbackEventsTx(params: {
    tx: Prisma.TransactionClient;
    paymentOrderId: string;
    disputeId: string;
    chargebackTransactionId: string;
    gatewayDisputeId: string;
    actorType: PaymentEventActorType;
    actorId: string | null;
    occurredAt: Date;
    clawback: {
      creditsRequested: number;
      revokedAmount: number;
      voidedLikeIds: string[];
      voidedMatchIds: string[];
      accountHeld: boolean;
      heldUserId: string | null;
    };
  }): Promise<void> {
    const {
      tx,
      paymentOrderId,
      disputeId,
      chargebackTransactionId,
      gatewayDisputeId,
      actorType,
      actorId,
      occurredAt,
      clawback,
    } = params;

    if (clawback.revokedAmount > 0) {
      await this.recordOrderEvent(tx, {
        paymentOrderId,
        eventType: PaymentOrderEventType.CREDITS_REVOKED,
        actorType,
        actorId,
        transactionId: chargebackTransactionId,
        disputeId,
        creditsDelta: -clawback.revokedAmount,
        occurredAt,
        metadata: {
          source: CreditSource.CHARGEBACK,
          creditsRequested: clawback.creditsRequested,
        },
      });
    }

    if (clawback.voidedLikeIds.length > 0) {
      await this.recordOrderEvent(tx, {
        paymentOrderId,
        eventType: PaymentOrderEventType.LIKES_VOIDED,
        actorType,
        actorId,
        disputeId,
        occurredAt,
        metadata: {
          voidedLikeIds: clawback.voidedLikeIds,
          voidedMatchIds: clawback.voidedMatchIds,
        },
      });
    }

    if (clawback.accountHeld && clawback.heldUserId) {
      await this.recordOrderEvent(tx, {
        paymentOrderId,
        eventType: PaymentOrderEventType.ACCOUNT_SUSPENDED,
        actorType,
        actorId,
        disputeId,
        occurredAt,
        metadata: {
          userId: clawback.heldUserId,
          reason: `${DISPUTE_HOLD_REASON_PREFIX} (${gatewayDisputeId})`,
        },
      });
    }
  }
}
