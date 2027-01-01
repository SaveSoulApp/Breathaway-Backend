import { Injectable } from '@nestjs/common';
import {
  DisputeType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  Prisma,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseHandler } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { StripeGateway } from '@modules/payments/gateways/stripe/stripe.gateway';
import { PaymentsService } from '@modules/payments/payments.service';
import { TransactionsService } from '@modules/transactions/transactions.service';

import { StripeWebhookRequestDto } from '../dto/request/stripe-payment-webhook.request.dto';

/** Stripe Checkout Session events that represent a completed/paid checkout. */
const CAPTURE_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);
/** Stripe Checkout Session events that represent a failed async payment. */
const FAILURE_EVENTS = new Set(['checkout.session.async_payment_failed']);
/** Stripe Checkout Session events that represent an expired session. */
const EXPIRE_EVENTS = new Set(['checkout.session.expired']);
/** Stripe Charge events that represent a refund. */
const REFUND_EVENTS = new Set(['charge.refunded']);
/** Stripe Dispute events that represent chargeback/inquiry lifecycle transitions. */
const DISPUTE_EVENTS = new Set([
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
]);

/**
 * Processes inbound Stripe Checkout Session webhook events.
 *
 * ## Responsibilities
 * - On `checkout.session.completed` / `checkout.session.async_payment_succeeded` (when `payment_status === 'paid'`):
 *   mark `PaymentOrder` PAID, record `Transaction` (keyed by `payment_intent` ID `pi_...`),
 *   and grant credits atomically via `PaymentsService.fulfil`.
 * - On `checkout.session.async_payment_failed`: mark `PENDING` `PaymentOrder` as `FAILED`.
 * - On `checkout.session.expired`: mark `PENDING` `PaymentOrder` as `EXPIRED`.
 * - All other events: acknowledged (200) and ignored.
 */
@Injectable()
export class StripePaymentHandler extends BaseHandler {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly transactionsService: TransactionsService,
    private readonly paymentsService: PaymentsService,
    private readonly stripeGateway: StripeGateway,
  ) {
    super(logger);
  }

  canHandle(dto: StripeWebhookRequestDto): boolean {
    return (
      Boolean(dto.type) &&
      (CAPTURE_EVENTS.has(dto.type!) ||
        FAILURE_EVENTS.has(dto.type!) ||
        EXPIRE_EVENTS.has(dto.type!) ||
        REFUND_EVENTS.has(dto.type!) ||
        DISPUTE_EVENTS.has(dto.type!))
    );
  }

  async handle(dto: StripeWebhookRequestDto): Promise<void> {
    const eventType = dto.type;
    const session = dto.data?.object;
    const sessionId = session?.id;
    const paymentIntentId = session?.payment_intent;

    const ctx = {
      event: eventType,
      eventId: dto.id,
      sessionId,
      paymentIntentId,
      step: 'stripe_payment_handler',
    };

    if (!sessionId) {
      this.logger.warn('Stripe webhook missing object ID', ctx);
      return;
    }

    // ── Refund path ─────────────────────────────────────────────────────────
    if (eventType && REFUND_EVENTS.has(eventType)) {
      await this.handleChargeRefunded(dto, ctx);
      return;
    }

    // ── Dispute / chargeback path ───────────────────────────────────────────
    if (eventType && DISPUTE_EVENTS.has(eventType)) {
      await this.handleChargeDispute(dto, ctx);
      return;
    }

    // ── Failure / expiration paths ──────────────────────────────────────────
    if (eventType && FAILURE_EVENTS.has(eventType)) {
      await this.updatePendingOrderStatus(
        sessionId,
        PaymentOrderStatus.FAILED,
        ctx,
      );
      return;
    }

    if (eventType && EXPIRE_EVENTS.has(eventType)) {
      await this.updatePendingOrderStatus(
        sessionId,
        PaymentOrderStatus.EXPIRED,
        ctx,
      );
      return;
    }

    // ── Capture path ────────────────────────────────────────────────────────
    // For delayed payment methods, `checkout.session.completed` can arrive while
    // `payment_status` is still `unpaid`; wait for `async_payment_succeeded`.
    if (session.payment_status !== 'paid') {
      this.logger.debug(
        'Stripe webhook: session not yet paid — skipping fulfillment',
        { ...ctx, paymentStatus: session.payment_status },
      );
      return;
    }

    const gatewayPaymentId = paymentIntentId || sessionId;

    // 1. Cheap idempotency pre-check.
    const existing = await this.transactionsService.findByGatewayTransaction(
      PaymentGateway.STRIPE,
      gatewayPaymentId,
    );

    if (existing) {
      this.logger.debug('Stripe webhook: payment already processed — skip', {
        ...ctx,
        transactionId: existing.id,
      });

      const payloadObj = existing.rawPayload as Record<string, unknown> | null;
      if (!payloadObj || !('type' in payloadObj)) {
        await this.transactionsService.attachRawPayload(
          existing.id,
          dto as unknown as Record<string, unknown>,
        );
      }

      return;
    }

    // 2. Resolve PaymentOrder by unique (gateway, gatewayOrderId) index.
    const order = await this.prisma.paymentOrder.findUnique({
      where: {
        gateway_gatewayOrderId: {
          gateway: PaymentGateway.STRIPE,
          gatewayOrderId: sessionId,
        },
      },
      include: {
        plan: {
          select: { id: true, creditsGranted: true },
        },
      },
    });

    if (!order) {
      this.logger.warn(
        'Stripe webhook: PaymentOrder not found for gatewayOrderId',
        ctx,
      );
      return;
    }

    if (order.status === PaymentOrderStatus.PAID) {
      this.logger.debug(
        'Stripe webhook: order already PAID — idempotent skip',
        ctx,
      );
      return;
    }

    if (order.status !== PaymentOrderStatus.PENDING) {
      this.logger.error(
        'Stripe webhook: paid session received for non-PENDING order',
        {
          ...ctx,
          orderId: order.id,
          orderStatus: order.status,
        },
      );
      return;
    }

    // 3. Fulfil atomically via shared PaymentsService method.
    try {
      await this.paymentsService.fulfil({
        order: {
          id: order.id,
          userId: order.userId,
          planId: order.planId,
          plan: order.plan,
          amount: order.amount,
          currency: order.currency,
          countryCode: order.countryCode,
          gateway: order.gateway,
        },
        gatewayPaymentId,
        gatewayOrderId: sessionId,
        ctx,
        rawPayload: dto as unknown as Record<string, unknown>,
      });
    } catch (error) {
      if (this.isDuplicate(error)) {
        this.logger.debug(
          'Stripe webhook: concurrent delivery already processed payment',
          ctx,
        );
        return;
      }
      this.logger.error('Stripe webhook: fulfillment failed', {
        ...ctx,
        err: serializeError(error),
      });
      throw error; // propagate -> Stripe retries
    }
  }

  private async updatePendingOrderStatus(
    gatewayOrderId: string,
    targetStatus: PaymentOrderStatus,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const pendingOrders = await tx.paymentOrder.findMany({
          where: {
            gatewayOrderId,
            gateway: PaymentGateway.STRIPE,
            status: PaymentOrderStatus.PENDING,
          },
          select: { id: true, amount: true },
        });

        const updated = await tx.paymentOrder.updateMany({
          where: {
            gatewayOrderId,
            gateway: PaymentGateway.STRIPE,
            status: PaymentOrderStatus.PENDING,
          },
          data: { status: targetStatus },
        });

        if (updated.count > 0 && pendingOrders.length > 0) {
          const eventType =
            targetStatus === PaymentOrderStatus.EXPIRED
              ? PaymentOrderEventType.PAYMENT_EXPIRED
              : PaymentOrderEventType.PAYMENT_FAILED;

          for (const pendingOrder of pendingOrders) {
            await this.paymentsService.recordOrderEvent(tx, {
              paymentOrderId: pendingOrder.id,
              eventType,
              previousStatus: PaymentOrderStatus.PENDING,
              newStatus: targetStatus,
              gatewayEventId:
                typeof ctx.eventId === 'string' ? ctx.eventId : gatewayOrderId,
              amount: pendingOrder.amount,
              metadata: { source: 'stripe_webhook', event: ctx.event ?? null },
            });
          }
        }
      });
      this.logger.log(`Stripe webhook: order marked ${targetStatus}`, ctx);
    } catch (error) {
      this.logger.error(
        `Stripe webhook: failed to mark order ${targetStatus}`,
        {
          ...ctx,
          err: serializeError(error),
        },
      );
    }
  }

  private async handleChargeRefunded(
    dto: StripeWebhookRequestDto,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const charge = dto.data?.object;
    if (!charge?.id) {
      return;
    }

    let refundItems: Array<{
      id?: string;
      amount?: number;
      currency?: string;
      reason?: string | null;
      status?: string | null;
      created?: number;
    }> = charge.refunds?.data ?? [];

    if (charge.refunds?.has_more || refundItems.length === 0) {
      const fullList = await this.stripeGateway.listSucceededRefundsForCharge(
        charge.id,
      );
      if (fullList.length > 0) {
        refundItems = fullList;
      }
    }

    const succeededRefunds = refundItems
      .filter((r) => r.status === 'succeeded' && Boolean(r.id))
      .sort((a, b) => (a.created ?? 0) - (b.created ?? 0));

    if (succeededRefunds.length > 0) {
      for (const refund of succeededRefunds) {
        const refundCurrency = refund.currency ?? charge.currency;
        const normalizedAmount = this.stripeGateway.fromStripeUnitAmount(
          refund.amount ?? 0,
          refundCurrency,
        );
        await this.paymentsService.processRefund({
          gateway: PaymentGateway.STRIPE,
          gatewayRefundId: refund.id!,
          gatewayPaymentId: charge.payment_intent ?? charge.id,
          gatewayEventId: dto.id,
          amount: normalizedAmount,
          currency: refundCurrency,
          reason: refund.reason ?? undefined,
          occurredAt: refund.created
            ? new Date(refund.created * 1000)
            : DateUtil.now(),
          rawPayload: dto as unknown as Record<string, unknown>,
        });
      }

      this.logger.log('Stripe webhook: refund(s) processed', {
        ...ctx,
        refundCount: succeededRefunds.length,
      });
      return;
    }

    if (charge.refunds?.data && charge.refunds.data.length > 0) {
      this.logger.debug(
        'Stripe charge.refunded contains no succeeded refunds — skip',
        ctx,
      );
      return;
    }

    const amount = this.stripeGateway.fromStripeUnitAmount(
      charge.amount_refunded ?? charge.amount ?? 0,
      charge.currency,
    );
    await this.paymentsService.processRefund({
      gateway: PaymentGateway.STRIPE,
      gatewayRefundId: charge.id,
      gatewayPaymentId: charge.payment_intent ?? charge.id,
      gatewayEventId: dto.id,
      amount,
      currency: charge.currency,
      occurredAt: charge.created
        ? new Date(charge.created * 1000)
        : DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log('Stripe webhook: refund processed', {
      ...ctx,
      gatewayRefundId: charge.id,
      amount,
    });
  }

  private async handleChargeDispute(
    dto: StripeWebhookRequestDto,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const dispute = dto.data?.object;
    if (!dispute?.id) {
      return;
    }

    let action:
      | 'OPEN'
      | 'INQUIRY_OPEN'
      | 'UPDATE'
      | 'INQUIRY_CLOSED'
      | 'WON'
      | 'LOST'
      | null = null;
    const isInquiryStatus =
      dispute.status === 'warning_needs_response' ||
      dispute.status === 'warning_under_review';

    if (dto.type === 'charge.dispute.created') {
      action = isInquiryStatus ? 'INQUIRY_OPEN' : 'OPEN';
    } else if (
      dto.type === 'charge.dispute.updated' ||
      dto.type === 'charge.dispute.funds_withdrawn' ||
      dto.type === 'charge.dispute.funds_reinstated'
    ) {
      action = 'UPDATE';
    } else if (dto.type === 'charge.dispute.closed') {
      if (dispute.status === 'warning_closed') {
        action = 'INQUIRY_CLOSED';
      } else if (dispute.status === 'won') {
        action = 'WON';
      } else if (dispute.status === 'lost') {
        action = 'LOST';
      }
    }

    if (!action) {
      this.logger.debug(
        'Stripe dispute closed with non-terminal status — skip',
        {
          ...ctx,
          disputeStatus: dispute.status,
        },
      );
      return;
    }

    const resolvedPaymentId =
      dispute.payment_intent ??
      (dispute.charge
        ? ((await this.stripeGateway.resolvePaymentIntentFromCharge(
            dispute.charge,
          )) ?? dispute.charge)
        : undefined);

    const normalizedAmount =
      typeof dispute.amount === 'number'
        ? this.stripeGateway.fromStripeUnitAmount(
            dispute.amount,
            dispute.currency,
          )
        : undefined;

    const disputeType =
      action === 'INQUIRY_OPEN' ||
      action === 'INQUIRY_CLOSED' ||
      isInquiryStatus
        ? DisputeType.INQUIRY
        : DisputeType.CHARGEBACK;

    await this.paymentsService.processDispute({
      gateway: PaymentGateway.STRIPE,
      gatewayDisputeId: dispute.id,
      action,
      gatewayPaymentId: resolvedPaymentId,
      gatewayEventId: dto.id,
      amount: normalizedAmount,
      currency: dispute.currency,
      reason: dispute.reason,
      disputeType,
      gatewayStatus: dispute.status ?? dto.type,
      paymentMethod: dispute.payment_method_details?.type,
      respondBy: dispute.evidence_details?.due_by
        ? new Date(dispute.evidence_details.due_by * 1000)
        : undefined,
      occurredAt: dispute.created
        ? new Date(dispute.created * 1000)
        : DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log(`Stripe webhook: dispute ${action} processed`, {
      ...ctx,
      gatewayDisputeId: dispute.id,
      action,
    });
  }

  private isDuplicate(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
