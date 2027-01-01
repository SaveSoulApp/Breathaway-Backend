import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditSource,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  Prisma,
  TransactionChannel,
  TransactionEnvironment,
  TransactionStatus,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { runInTransactionWithPostCommit } from '@infrastructure/database/transaction.utils';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';
import { CreditsService } from '@modules/credits/credits.service';
import { TransactionsService } from '@modules/transactions/transactions.service';

import {
  PAYMENT_COMPLETED_EVENT,
  PaymentCompletedEvent,
} from './events/payment-completed.event';
import {
  GatewayOrderStatus,
  PaymentGatewayAdapter,
} from './gateways/payment-gateway.interface';
import { CashfreeGateway } from './gateways/cashfree/cashfree.gateway';
import { RazorpayGateway } from './gateways/razorpay/razorpay.gateway';
import { StripeGateway } from './gateways/stripe/stripe.gateway';
import { PaymentLifecycleService } from './payment-lifecycle.service';
import { internalAmountToMajorDecimal } from './utils/currency-units.utils';

/** PENDING orders older than this are eligible for reconciliation. */
const STALE_AFTER_MINUTES = 15;
/** PENDING orders older than this (and still PENDING at the gateway) are expired. */
const EXPIRE_AFTER_MINUTES = 60;
/** Hard ceiling after which orders are expired even if gateway polling fails. */
const HARD_EXPIRE_AFTER_MINUTES = 120;
/** Maximum number of orders polled concurrently per reconciliation batch. */
const RECONCILE_CONCURRENCY = 5;

/**
 * Reconciles stale PENDING payment orders by polling the gateway for their
 * actual status. Invoked via HTTP POST by GCP Cloud Scheduler every 2 minutes
 * at `/api/v1/internal/jobs/reconcile-payments`.
 *
 * Using Cloud Scheduler (instead of `@Cron`) ensures exactly one invocation
 * fires per tick across all Cloud Run instances, and the job does not silently
 * drop when the service scales to zero.
 *
 * This is the **safety net** for payments where the Razorpay or Cashfree webhook
 * was never delivered (network failure, Cloud Run cold-start, dashboard test).
 * Without reconciliation, a user who paid might never receive their credits.
 *
 * ## Idempotency
 * Fulfillment uses the same atomic `$transaction` block as the webhook handler.
 * The `@@unique([gateway, gatewayTransactionId])` constraint on `Transaction`
 * ensures credits are never double-granted, even if the webhook and the
 * reconciliation job race on the same payment.
 */
@Injectable()
export class PaymentsReconciliationService extends BaseService {
  private readonly gatewayMap: Map<string, PaymentGatewayAdapter>;
  private readonly isProduction: boolean;

  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly creditsService: CreditsService,
    private readonly transactionsService: TransactionsService,
    private readonly razorpayGateway: RazorpayGateway,
    private readonly cashfreeGateway: CashfreeGateway,
    private readonly stripeGateway: StripeGateway,
    private readonly paymentLifecycleService: PaymentLifecycleService,
  ) {
    super(logger);
    this.gatewayMap = new Map<string, PaymentGatewayAdapter>([
      [razorpayGateway.provider, razorpayGateway],
      [cashfreeGateway.provider, cashfreeGateway],
      [stripeGateway.provider, stripeGateway],
    ]);
    this.isProduction = isProductionEnvironment(this.configService);
  }

  /**
   * Polls all PENDING orders older than 15 minutes and settles their status.
   *
   * - Captured → fulfil (mark PAID, grant credits, emit PAYMENT_COMPLETED_EVENT).
   * - Failed / cancelled → mark FAILED.
   * - Still pending on gateway + older than 60 min → mark EXPIRED.
   * - Past `HARD_EXPIRE_AFTER_MINUTES` (120 min) even if gateway polling fails → force EXPIRED.
   *
   * Called by `MaintenanceController` via `POST /api/v1/internal/jobs/reconcile-payments`,
   * which is itself triggered by GCP Cloud Scheduler every 2 minutes.
   * Each invocation is independent — no shared state.
   *
   * @returns A summary of the reconciliation run.
   */
  async reconcileStaleOrders(): Promise<{
    total: number;
    settled: number;
    failed: number;
    expired: number;
  }> {
    const now = DateUtil.now();
    const staleThreshold = DateUtil.dayjs(now)
      .subtract(STALE_AFTER_MINUTES, 'minute')
      .toDate();

    const staleOrders = await this.prisma.paymentOrder.findMany({
      where: {
        status: PaymentOrderStatus.PENDING,
        createdAt: { lt: staleThreshold },
      },
      include: {
        plan: {
          select: { id: true, creditsGranted: true },
        },
      },
      take: 50, // process at most 50 per tick to bound execution time
    });

    if (staleOrders.length === 0)
      return { total: 0, settled: 0, failed: 0, expired: 0 };

    this.logger.debug('Reconciliation: processing stale orders', {
      count: staleOrders.length,
      step: 'reconcile_start',
    });

    let settled = 0;
    let failed = 0;
    let expired = 0;

    const expireThreshold = DateUtil.dayjs(now)
      .subtract(EXPIRE_AFTER_MINUTES, 'minute')
      .toDate();
    const hardExpireThreshold = DateUtil.dayjs(now)
      .subtract(HARD_EXPIRE_AFTER_MINUTES, 'minute')
      .toDate();

    for (let i = 0; i < staleOrders.length; i += RECONCILE_CONCURRENCY) {
      const batch = staleOrders.slice(i, i + RECONCILE_CONCURRENCY);
      const outcomes = await Promise.all(
        batch.map(async (order) => {
          const ctx = {
            orderId: order.id,
            userId: order.userId,
            gateway: order.gateway,
            gatewayOrderId: order.gatewayOrderId,
            step: 'reconcile_order',
          };

          try {
            const adapter = this.gatewayMap.get(order.gateway);
            if (!adapter) {
              this.logger.warn('Reconciliation: no adapter for gateway', ctx);
              return 'noop' as const;
            }

            // Always poll the gateway first so a paid order is never expired
            // even if a cron tick was delayed past EXPIRE_AFTER_MINUTES.
            const summary = adapter.fetchOrderSummary
              ? await adapter.fetchOrderSummary(order.gatewayOrderId)
              : {
                  status: await adapter.fetchOrderStatus(order.gatewayOrderId),
                  capturedPaymentId: null,
                };

            if (summary.status === GatewayOrderStatus.CAPTURED) {
              await this.fulfilFromReconciliation(
                order,
                ctx,
                summary.capturedPaymentId,
              );
              return 'settled' as const;
            } else if (
              summary.status === GatewayOrderStatus.FAILED ||
              summary.status === GatewayOrderStatus.CANCELLED
            ) {
              await this.prisma.$transaction(async (tx) => {
                await tx.paymentOrder.update({
                  where: { id: order.id, status: PaymentOrderStatus.PENDING },
                  data: { status: PaymentOrderStatus.FAILED },
                });
                await this.paymentLifecycleService.recordOrderEvent(tx, {
                  paymentOrderId: order.id,
                  eventType: PaymentOrderEventType.PAYMENT_FAILED,
                  previousStatus: PaymentOrderStatus.PENDING,
                  newStatus: PaymentOrderStatus.FAILED,
                  gatewayEventId: order.gatewayOrderId,
                  amount: order.amount,
                  metadata: {
                    source: 'reconciliation',
                    gatewayStatus: summary.status,
                  },
                });
              });
              if (order.userId) {
                this.emitAuditLog({
                  actionType: AuditActionType.PAYMENT_FAILED,
                  userId: order.userId,
                  resourceId: order.id,
                  actorType: AuditActorType.SYSTEM,
                  metadata: {
                    gateway: order.gateway,
                    gatewayOrderId: order.gatewayOrderId,
                    amount: order.amount,
                    source: 'reconciliation',
                    gatewayStatus: summary.status,
                  },
                });
              }
              this.logger.log('Reconciliation: order marked FAILED', ctx);
              return 'failed' as const;
            } else if (order.createdAt < expireThreshold) {
              await this.prisma.$transaction(async (tx) => {
                await tx.paymentOrder.update({
                  where: { id: order.id, status: PaymentOrderStatus.PENDING },
                  data: { status: PaymentOrderStatus.EXPIRED },
                });
                await this.paymentLifecycleService.recordOrderEvent(tx, {
                  paymentOrderId: order.id,
                  eventType: PaymentOrderEventType.PAYMENT_EXPIRED,
                  previousStatus: PaymentOrderStatus.PENDING,
                  newStatus: PaymentOrderStatus.EXPIRED,
                  gatewayEventId: order.gatewayOrderId,
                  amount: order.amount,
                  metadata: { source: 'reconciliation_ttl' },
                });
              });
              if (order.userId) {
                this.emitAuditLog({
                  actionType: AuditActionType.PAYMENT_EXPIRED,
                  userId: order.userId,
                  resourceId: order.id,
                  actorType: AuditActorType.SYSTEM,
                  metadata: {
                    gateway: order.gateway,
                    gatewayOrderId: order.gatewayOrderId,
                    amount: order.amount,
                    source: 'reconciliation_ttl',
                  },
                });
              }
              this.logger.log('Reconciliation: order expired', ctx);
              return 'expired' as const;
            }
            return 'noop' as const;
          } catch (error) {
            this.logger.error('Reconciliation: error processing order', {
              ...ctx,
              err: serializeError(error),
            });

            if (order.createdAt < hardExpireThreshold) {
              try {
                await this.prisma.$transaction(async (tx) => {
                  await tx.paymentOrder.update({
                    where: { id: order.id, status: PaymentOrderStatus.PENDING },
                    data: { status: PaymentOrderStatus.EXPIRED },
                  });
                  await this.paymentLifecycleService.recordOrderEvent(tx, {
                    paymentOrderId: order.id,
                    eventType: PaymentOrderEventType.PAYMENT_EXPIRED,
                    previousStatus: PaymentOrderStatus.PENDING,
                    newStatus: PaymentOrderStatus.EXPIRED,
                    gatewayEventId: order.gatewayOrderId,
                    amount: order.amount,
                    metadata: { source: 'reconciliation_hard_ttl' },
                  });
                });
                if (order.userId) {
                  this.emitAuditLog({
                    actionType: AuditActionType.PAYMENT_EXPIRED,
                    userId: order.userId,
                    resourceId: order.id,
                    actorType: AuditActorType.SYSTEM,
                    metadata: {
                      gateway: order.gateway,
                      gatewayOrderId: order.gatewayOrderId,
                      amount: order.amount,
                      source: 'reconciliation_hard_ttl',
                    },
                  });
                }
                this.logger.warn(
                  'Reconciliation: order hard-expired after gateway polling failure',
                  ctx,
                );
                return 'expired' as const;
              } catch (expireErr) {
                this.logger.error(
                  'Reconciliation: failed to hard-expire order',
                  {
                    ...ctx,
                    err: serializeError(expireErr),
                  },
                );
              }
            }
            // Do not rethrow — continue processing remaining orders.
            return 'noop' as const;
          }
        }),
      );

      for (const outcome of outcomes) {
        if (outcome === 'settled') settled++;
        else if (outcome === 'failed') failed++;
        else if (outcome === 'expired') expired++;
      }
    }

    this.logger.event(LOG_EVENT.SUBSCRIPTION_PURCHASE_COMPLETED, {
      total: staleOrders.length,
      settled,
      failed,
      expired,
      step: 'reconcile_complete',
    });

    return { total: staleOrders.length, settled, failed, expired };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Fetches the actual `gatewayTransactionId` via `adapter.fetchCapturedPaymentId` (when
   * supported, falling back to a `rcn_<gatewayOrderId>` synthetic ID otherwise) and
   * delegates to `PaymentsService.fulfil` so later webhooks or verify calls share the same key.
   */
  private async fulfilFromReconciliation(
    order: {
      id: string;
      userId: string | null;
      planId: string;
      plan: { id: string; creditsGranted: number };
      amount: number;
      currency: string;
      countryCode: string;
      gateway: PaymentGateway;
      gatewayOrderId: string;
    },
    ctx: Record<string, unknown>,
    preFetchedPaymentId?: string | null,
  ): Promise<void> {
    let gatewayPaymentId = preFetchedPaymentId || `rcn_${order.gatewayOrderId}`;

    // Fetch the actual payment ID from the gateway order when not already retrieved.
    if (!preFetchedPaymentId) {
      try {
        const adapter = this.gatewayMap.get(order.gateway);
        if (adapter?.fetchCapturedPaymentId) {
          const paymentId = await adapter.fetchCapturedPaymentId(
            order.gatewayOrderId,
          );
          if (paymentId) {
            gatewayPaymentId = paymentId;
          }
        }
      } catch {
        // Fall through — use the fallback reconciliation ID.
      }
    }

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        await tx.paymentOrder.update({
          where: { id: order.id, status: PaymentOrderStatus.PENDING },
          data: { status: PaymentOrderStatus.PAID },
        });

        const transaction = await this.transactionsService.record(
          {
            userId: order.userId ?? undefined,
            gateway: order.gateway,
            gatewayTransactionId: gatewayPaymentId,
            gatewayEventId: order.gatewayOrderId,
            status: TransactionStatus.COMPLETED,
            environment,
            channel: TransactionChannel.WEB,
            productId: order.planId,
            creditsGranted: order.plan.creditsGranted,
            amount: internalAmountToMajorDecimal(order.amount, order.currency),
            currency: order.currency,
            countryCode: order.countryCode,
            occurredAt: DateUtil.now().toISOString(),
            rawPayload: {
              source: 'reconciliation',
              gatewayOrderId: order.gatewayOrderId,
              gatewayPaymentId,
            },
          },
          tx,
        );

        await tx.paymentOrder.update({
          where: { id: order.id },
          data: { transactionId: transaction.id },
        });

        // Grant credits — PURCHASE credits are permanent (no expiryDays).
        if (order.userId) {
          await this.creditsService.grantCredits(
            {
              userId: order.userId,
              amount: order.plan.creditsGranted,
              source: CreditSource.PURCHASE,
              referenceId: transaction.id,
            },
            tx,
          );
        }

        await this.paymentLifecycleService.recordOrderEvent(tx, {
          paymentOrderId: order.id,
          eventType: PaymentOrderEventType.PAYMENT_CAPTURED,
          previousStatus: PaymentOrderStatus.PENDING,
          newStatus: PaymentOrderStatus.PAID,
          transactionId: transaction.id,
          gatewayEventId: gatewayPaymentId,
          amount: order.amount,
          creditsDelta: order.plan.creditsGranted,
          metadata: { source: 'reconciliation', gateway: order.gateway },
        });
      });

      if (order.userId) {
        this.eventEmitter.emit(
          PAYMENT_COMPLETED_EVENT,
          new PaymentCompletedEvent(
            order.userId,
            order.id,
            order.plan.creditsGranted,
            order.amount,
            order.currency,
          ),
        );
      }

      this.logger.log('Reconciliation: order settled and credits granted', {
        ...ctx,
        creditsGranted: order.plan.creditsGranted,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2002' || error.code === 'P2025')
      ) {
        this.logger.debug(
          'Reconciliation: concurrent processing already settled this order',
          ctx,
        );
        return;
      }
      throw error;
    }
  }
}
