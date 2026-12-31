import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditSource,
  DisputeStatus,
  LikeStatus,
  MatchStatus,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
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
  runInTransactionWithPostCommit,
} from '@infrastructure/database/transaction.utils';
import { AuditActionType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';
import { BlocksService } from '@modules/blocks/blocks.service';
import { CreditsService } from '@modules/credits/credits.service';
import { LikesConfig } from '@modules/likes/config/likes.config';
import { TransactionsService } from '@modules/transactions/transactions.service';

import { OrderNotFoundException } from './application/exceptions';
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

const DISPUTE_HOLD_REASON_PREFIX = 'Payment dispute opened';

export interface ProcessRefundParams {
  gateway: PaymentGateway;
  gatewayRefundId: string;
  gatewayPaymentId?: string;
  gatewayOrderId?: string;
  gatewayEventId?: string;
  /** Refunded amount in smallest currency unit (e.g., paise / cents). */
  amount: number;
  currency?: string;
  reason?: string;
  occurredAt?: Date;
  rawPayload?: Record<string, unknown>;
}

export interface ProcessDisputeParams {
  gateway: PaymentGateway;
  gatewayDisputeId: string;
  action: 'OPEN' | 'WON' | 'LOST';
  gatewayPaymentId?: string;
  gatewayOrderId?: string;
  gatewayEventId?: string;
  /** Disputed amount in smallest currency unit (e.g., paise / cents). */
  amount?: number;
  currency?: string;
  reason?: string;
  occurredAt?: Date;
  rawPayload?: Record<string, unknown>;
}

export interface RecordOrderEventParams {
  paymentOrderId: string;
  eventType: PaymentOrderEventType;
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

    const order = await this.transactionsService.findOrderByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!order) {
      this.logger.warn(
        'Refund webhook: matching PaymentOrder not found — skipping',
        ctx,
      );
      return;
    }

    const refundAmount = Math.min(Math.round(amount), order.amount);
    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "PaymentOrder" WHERE id = ${order.id} FOR UPDATE`;
        }

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: order.id },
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

        if (!lockedOrder || lockedOrder.status === PaymentOrderStatus.PENDING) {
          this.logger.warn(
            'Refund webhook: order missing or still PENDING — skipping',
            { ...ctx, orderId: order.id, step: 'validate_refund_order' },
          );
          return;
        }

        const refundTx = await this.transactionsService.record(
          {
            userId: lockedOrder.userId,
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
            amount: refundAmount / 100,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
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

        let creditsToRevoke = 0;
        if (!hasOpenOrLostDispute && remainingRevocable > 0) {
          const proportional =
            lockedOrder.amount > 0
              ? Math.floor(
                  lockedOrder.plan.creditsGranted *
                    (refundAmount / lockedOrder.amount),
                )
              : lockedOrder.plan.creditsGranted;
          creditsToRevoke = Math.min(
            remainingRevocable,
            Math.max(0, proportional),
          );
        }

        let revokedAmount = 0;
        if (
          creditsToRevoke > 0 &&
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
            amount: refundAmount,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
            creditsRevoked: revokedAmount,
            reason: reason?.slice(0, 255) ?? null,
            occurredAt,
            rawPayload: sanitizedPayload,
          },
        });

        const cumulativeRefunded =
          lockedOrder.refunds.reduce((sum, r) => sum + r.amount, 0) +
          refundAmount;
        const isFullRefund = cumulativeRefunded >= lockedOrder.amount;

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
        }

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.REFUND_PROCESSED,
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
            reason: reason ?? null,
            isFullRefund,
            skippedClawbackDueToDispute: hasOpenOrLostDispute,
          },
        });

        if (revokedAmount > 0) {
          await this.recordOrderEvent(tx, {
            paymentOrderId: lockedOrder.id,
            eventType: PaymentOrderEventType.CREDITS_REVOKED,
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
            status: true,
            amount: true,
            currency: true,
            reason: true,
            creditsRequested: true,
            creditsRevoked: true,
            likesVoidedCount: true,
            voidedLikeIds: true,
            voidedMatchIds: true,
            accountHeld: true,
            openedAt: true,
            closedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        events: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            eventType: true,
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
      ...(query.gateway ? { gateway: query.gateway } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.paymentOrderId ? { paymentOrderId: query.paymentOrderId } : {}),
    };

    const [total, data] = await Promise.all([
      this.prisma.paymentDispute.count({ where }),
      this.prisma.paymentDispute.findMany({
        where,
        orderBy: { openedAt: 'desc' },
        skip,
        take: safeLimit,
        select: {
          id: true,
          paymentOrderId: true,
          userId: true,
          chargebackTransactionId: true,
          gateway: true,
          gatewayDisputeId: true,
          status: true,
          amount: true,
          currency: true,
          reason: true,
          creditsRequested: true,
          creditsRevoked: true,
          likesVoidedCount: true,
          voidedLikeIds: true,
          voidedMatchIds: true,
          accountHeld: true,
          openedAt: true,
          closedAt: true,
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

    const order = await this.transactionsService.findOrderByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!order) {
      this.logger.warn(
        'Dispute webhook: matching PaymentOrder not found — skipping',
        ctx,
      );
      return;
    }

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    let shouldRevokeAuthCache = false;
    let heldUserId: string | null = null;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "PaymentOrder" WHERE id = ${order.id} FOR UPDATE`;
        }

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: order.id },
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

        if (!lockedOrder || lockedOrder.status === PaymentOrderStatus.PENDING) {
          this.logger.warn(
            'Dispute webhook: order missing or still PENDING — skipping',
            { ...ctx, orderId: order.id, step: 'validate_dispute_order' },
          );
          return;
        }

        const disputedAmount =
          amount && amount > 0
            ? Math.min(Math.round(amount), lockedOrder.amount)
            : lockedOrder.amount;

        const chargebackTx = await this.transactionsService.record(
          {
            userId: lockedOrder.userId,
            gateway,
            gatewayTransactionId: gatewayDisputeId,
            gatewayEventId:
              gatewayEventId ?? gatewayOrderId ?? lockedOrder.gatewayOrderId,
            type: TransactionType.CHARGEBACK,
            status: TransactionStatus.COMPLETED,
            environment,
            channel: TransactionChannel.WEB,
            productId: lockedOrder.planId,
            creditsGranted: 0,
            amount: disputedAmount / 100,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
            countryCode: lockedOrder.countryCode,
            occurredAt: occurredAt.toISOString(),
            rawPayload,
          },
          tx,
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
        const proportionalCredits =
          lockedOrder.amount > 0
            ? Math.floor(
                lockedOrder.plan.creditsGranted *
                  (disputedAmount / lockedOrder.amount),
              )
            : lockedOrder.plan.creditsGranted;
        const creditsRequested = Math.min(
          remainingRevocable,
          Math.max(0, proportionalCredits),
        );

        let revokedAmount = 0;
        let voidedLikeIds: string[] = [];
        let voidedMatchIds: string[] = [];
        let voidedLikeSnapshots: VoidedLikeSnapshot[] = [];
        let accountHeld = false;

        const activeUser =
          lockedOrder.user && !lockedOrder.user.deletedAt
            ? lockedOrder.user
            : null;

        if (activeUser && creditsRequested > 0) {
          const revokeResult =
            await this.creditsService.revokeCreditsForPaymentEvent(
              {
                userId: activeUser.id,
                maxAmount: creditsRequested,
                source: CreditSource.CHARGEBACK,
                referenceId: chargebackTx.id,
              },
              tx,
            );
          revokedAmount = revokeResult.revokedAmount;

          if (revokeResult.candidateVoidLikeIds.length > 0) {
            const voided = await this.voidLikesAndMatchesForDispute(
              tx,
              activeUser.id,
              revokeResult.candidateVoidLikeIds,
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
            status: DisputeStatus.OPEN,
            amount: disputedAmount,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
            reason: reason?.slice(0, 255) ?? null,
            creditsRequested,
            creditsRevoked: revokedAmount,
            likesVoidedCount: voidedLikeIds.length,
            voidedLikeIds,
            voidedMatchIds,
            voidedLikeSnapshots:
              voidedLikeSnapshots.length > 0
                ? (voidedLikeSnapshots as unknown as Prisma.InputJsonValue)
                : Prisma.DbNull,
            accountHeld,
            openedAt: occurredAt,
            rawPayload: sanitizedPayload,
          },
        });

        await tx.paymentOrder.update({
          where: { id: lockedOrder.id },
          data: { status: PaymentOrderStatus.DISPUTED },
        });

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.DISPUTE_OPENED,
          previousStatus: lockedOrder.status,
          newStatus: PaymentOrderStatus.DISPUTED,
          transactionId: chargebackTx.id,
          disputeId: disputeRow.id,
          gatewayEventId: gatewayEventId ?? gatewayDisputeId,
          amount: disputedAmount,
          occurredAt,
          metadata: {
            gatewayDisputeId,
            reason: reason ?? null,
            creditsRequested,
          },
        });

        if (revokedAmount > 0) {
          await this.recordOrderEvent(tx, {
            paymentOrderId: lockedOrder.id,
            eventType: PaymentOrderEventType.CREDITS_REVOKED,
            transactionId: chargebackTx.id,
            disputeId: disputeRow.id,
            creditsDelta: -revokedAmount,
            occurredAt,
            metadata: {
              source: CreditSource.CHARGEBACK,
              creditsRequested,
            },
          });
        }

        if (voidedLikeIds.length > 0) {
          await this.recordOrderEvent(tx, {
            paymentOrderId: lockedOrder.id,
            eventType: PaymentOrderEventType.LIKES_VOIDED,
            disputeId: disputeRow.id,
            occurredAt,
            metadata: {
              voidedLikeIds,
              voidedMatchIds,
            },
          });
        }

        if (accountHeld && heldUserId) {
          await this.recordOrderEvent(tx, {
            paymentOrderId: lockedOrder.id,
            eventType: PaymentOrderEventType.ACCOUNT_SUSPENDED,
            disputeId: disputeRow.id,
            occurredAt,
            metadata: {
              userId: heldUserId,
              reason: `${DISPUTE_HOLD_REASON_PREFIX} (${gatewayDisputeId})`,
            },
          });
        }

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
            revokedAmount,
            voidedLikeIds,
            voidedMatchIds,
            voidedLikeSnapshots,
            accountHeld,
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
    const { gateway, gatewayDisputeId, action, gatewayEventId, rawPayload } =
      params;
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

    if (dispute.status === targetDisputeStatus) {
      this.logger.debug(
        `Dispute already closed as ${targetDisputeStatus} — idempotent skip`,
        ctx,
      );
      return;
    }

    await runInTransactionWithPostCommit(this.prisma, async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM "PaymentOrder" WHERE id = ${dispute.paymentOrderId} FOR UPDATE`;
      }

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

      if (!freshDispute || freshDispute.status === targetDisputeStatus) {
        return;
      }

      const order = freshDispute.paymentOrder;
      const sanitizedPayload = rawPayload
        ? this.transactionsService.sanitizePayloadForStorage(rawPayload)
        : undefined;

      await tx.paymentDispute.update({
        where: { id: freshDispute.id },
        data: {
          status: targetDisputeStatus,
          closedAt: occurredAt,
          ...(sanitizedPayload ? { rawPayload: sanitizedPayload } : {}),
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

      await this.recordOrderEvent(tx, {
        paymentOrderId: order.id,
        eventType:
          targetDisputeStatus === DisputeStatus.WON
            ? PaymentOrderEventType.DISPUTE_WON
            : PaymentOrderEventType.DISPUTE_LOST,
        previousStatus: order.status,
        newStatus: nextOrderStatus,
        transactionId: freshDispute.chargebackTransactionId,
        disputeId: freshDispute.id,
        gatewayEventId: gatewayEventId ?? gatewayDisputeId,
        amount: freshDispute.amount,
        occurredAt,
        metadata: { gatewayDisputeId, outcome: targetDisputeStatus },
      });

      let creditsRestored = 0;
      let likesRestoredCount = 0;
      let matchesRestoredCount = 0;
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
            occurredAt,
          );
          likesRestoredCount = reversal.restoredLikeIds.length;
          matchesRestoredCount = reversal.restoredMatchIds.length;
          creditsRestored += reversal.fallbackCreditsGranted;

          await this.recordOrderEvent(tx, {
            paymentOrderId: order.id,
            eventType: PaymentOrderEventType.LIKES_RESTORED,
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
            actionType: AuditActionType.PAYMENT_DISPUTE_RESOLVED,
            userId: order.userId,
            resourceId: freshDispute.id,
            metadata: {
              orderId: order.id,
              gateway,
              gatewayDisputeId,
              outcome: targetDisputeStatus,
              creditsRestored,
              likesRestoredCount,
              matchesRestoredCount,
              accountRestored,
            },
          });

          if (accountRestored) {
            this.emitAuditLog({
              actionType: AuditActionType.USER_MODERATION_UPDATED,
              userId: order.userId,
              resourceId: order.userId,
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
    candidateLikeIds: string[],
    shortfall: number,
    now: Date,
  ): Promise<{
    voidedLikeIds: string[];
    voidedMatchIds: string[];
    snapshots: VoidedLikeSnapshot[];
  }> {
    if (candidateLikeIds.length === 0 || shortfall <= 0) {
      return { voidedLikeIds: [], voidedMatchIds: [], snapshots: [] };
    }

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
    const maxLikesToVoid = Math.floor(shortfall / LikesConfig.CREDITS_PER_LIKE);
    const orderedLikes = candidateLikeIds
      .map((id) => likeById.get(id))
      .filter((l): l is NonNullable<typeof l> => Boolean(l))
      .slice(0, maxLikesToVoid);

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
      where: { id: { in: allLikeIdsToVoid } },
      data: { status: LikeStatus.VOIDED },
    });

    if (voidedMatchIds.length > 0) {
      await tx.match.updateMany({
        where: { id: { in: voidedMatchIds } },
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
    now: Date,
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

    const [likes, matches, counterpartUsers, blockedPartnerIds] =
      await Promise.all([
        tx.like.findMany({
          where: { id: { in: [...likeIds, ...counterpartLikeIds] } },
          select: { id: true, status: true, deletedAt: true },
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
        like.deletedAt === null
      ) {
        restoredLikeIds.push(snap.likeId);
        pendingLikeIdsToRestore.push(snap.likeId);
        continue;
      }

      fallbackCreditedLikeIds.push(snap.likeId);
    }

    if (pendingLikeIdsToRestore.length > 0) {
      await tx.like.updateMany({
        where: { id: { in: pendingLikeIdsToRestore } },
        data: { status: LikeStatus.PENDING },
      });
    }

    if (restoredMatchIds.length > 0) {
      await tx.match.updateMany({
        where: { id: { in: restoredMatchIds } },
        data: { status: MatchStatus.ACTIVE, deletedAt: null },
      });
      await tx.like.updateMany({
        where: { id: { in: matchedLikeIdsToRestore } },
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
          referenceId: `${disputeId}:likes:${now.getTime()}`,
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
    userId: string;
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
    } = params;

    this.emitAuditLog({
      actionType: AuditActionType.PAYMENT_DISPUTED,
      userId,
      resourceId: disputeId,
      metadata: {
        orderId,
        gateway,
        gatewayDisputeId,
        amount: disputedAmount,
        creditsRevoked: revokedAmount,
        voidedLikeIds,
        voidedMatchIds,
        accountHeld,
      },
    });

    if (accountHeld) {
      this.emitAuditLog({
        actionType: AuditActionType.USER_MODERATION_UPDATED,
        userId,
        resourceId: userId,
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
        metadata: { reason: 'CHARGEBACK_DISPUTE', disputeId },
      });
      if (snap.matchId) {
        this.emitAuditLog({
          actionType: AuditActionType.MATCH_UNMATCHED,
          userId,
          resourceId: snap.matchId,
          metadata: { reason: 'CHARGEBACK_DISPUTE', disputeId },
        });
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
      rawPayload,
    } = params;
    const occurredAt = params.occurredAt ?? DateUtil.now();

    const order = await this.transactionsService.findOrderByGatewayPayment(
      gateway,
      gatewayPaymentId,
      gatewayOrderId,
    );

    if (!order) {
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
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "PaymentOrder" WHERE id = ${order.id} FOR UPDATE`;
        }

        const lockedOrder = await tx.paymentOrder.findUnique({
          where: { id: order.id },
          select: {
            id: true,
            userId: true,
            planId: true,
            amount: true,
            currency: true,
            countryCode: true,
            status: true,
            gatewayOrderId: true,
          },
        });

        if (!lockedOrder || lockedOrder.status === PaymentOrderStatus.PENDING) {
          return;
        }

        const disputedAmount =
          amount && amount > 0
            ? Math.min(Math.round(amount), lockedOrder.amount)
            : lockedOrder.amount;

        const chargebackTx = await this.transactionsService.record(
          {
            userId: lockedOrder.userId,
            gateway,
            gatewayTransactionId: gatewayDisputeId,
            gatewayEventId:
              gatewayEventId ?? gatewayOrderId ?? lockedOrder.gatewayOrderId,
            type: TransactionType.CHARGEBACK,
            status: TransactionStatus.COMPLETED,
            environment,
            channel: TransactionChannel.WEB,
            productId: lockedOrder.planId,
            creditsGranted: 0,
            amount: disputedAmount / 100,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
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
            status: DisputeStatus.WON,
            amount: disputedAmount,
            currency: (currency ?? lockedOrder.currency).toUpperCase(),
            reason: reason?.slice(0, 255) ?? null,
            creditsRequested: 0,
            creditsRevoked: 0,
            likesVoidedCount: 0,
            voidedLikeIds: [],
            voidedMatchIds: [],
            accountHeld: false,
            openedAt: occurredAt,
            closedAt: occurredAt,
            rawPayload: sanitizedPayload,
          },
        });

        await this.recordOrderEvent(tx, {
          paymentOrderId: lockedOrder.id,
          eventType: PaymentOrderEventType.DISPUTE_WON,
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
}
