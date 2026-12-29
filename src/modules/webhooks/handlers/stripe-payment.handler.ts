import { Injectable } from '@nestjs/common';
import { PaymentGateway, PaymentOrderStatus, Prisma } from '@prisma/client';

import { serializeError } from '@common/utils/error.utils';
import { BaseHandler } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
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
  ) {
    super(logger);
  }

  canHandle(dto: StripeWebhookRequestDto): boolean {
    return (
      Boolean(dto.type) &&
      (CAPTURE_EVENTS.has(dto.type!) ||
        FAILURE_EVENTS.has(dto.type!) ||
        EXPIRE_EVENTS.has(dto.type!))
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
      this.logger.warn('Stripe webhook missing Checkout Session ID', ctx);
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

  private isDuplicate(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
