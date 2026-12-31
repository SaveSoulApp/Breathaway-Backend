import { Injectable, Optional } from '@nestjs/common';
import { PaymentGateway, PaymentOrderStatus, Prisma } from '@prisma/client';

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
/** Stripe Dispute events that represent chargeback lifecycle transitions. */
const DISPUTE_EVENTS = new Set([
  'charge.dispute.created',
  'charge.dispute.closed',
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
    @Optional() private readonly stripeGateway?: StripeGateway,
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
      await this.prisma.paymentOrder.updateMany({
        where: {
          gatewayOrderId,
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: targetStatus },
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

    const succeededRefunds = (charge.refunds?.data ?? [])
      .filter((r) => !r.status || r.status === 'succeeded')
      .sort((a, b) => (a.created ?? 0) - (b.created ?? 0));

    if (succeededRefunds.length > 0) {
      for (const refund of succeededRefunds) {
        const gatewayRefundId = refund.id ?? charge.id;
        const amount = refund.amount ?? 0;
        await this.paymentsService.processRefund({
          gateway: PaymentGateway.STRIPE,
          gatewayRefundId,
          gatewayPaymentId: charge.payment_intent ?? charge.id,
          gatewayEventId: dto.id,
          amount,
          currency: refund.currency ?? charge.currency,
          reason: refund.reason,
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

    const amount = charge.amount_refunded ?? charge.amount ?? 0;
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

    let action: 'OPEN' | 'WON' | 'LOST' | null = null;
    if (dto.type === 'charge.dispute.created') {
      action = 'OPEN';
    } else if (dto.type === 'charge.dispute.closed') {
      if (dispute.status === 'won') {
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
        ? ((await this.stripeGateway?.resolvePaymentIntentFromCharge(
            dispute.charge,
          )) ?? dispute.charge)
        : undefined);

    await this.paymentsService.processDispute({
      gateway: PaymentGateway.STRIPE,
      gatewayDisputeId: dispute.id,
      action,
      gatewayPaymentId: resolvedPaymentId,
      gatewayEventId: dto.id,
      amount: dispute.amount,
      currency: dispute.currency,
      reason: dispute.reason,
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
