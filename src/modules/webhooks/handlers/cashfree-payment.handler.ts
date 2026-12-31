import { Injectable } from '@nestjs/common';
import { PaymentGateway, PaymentOrderStatus, Prisma } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseHandler } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { PaymentsService } from '@modules/payments/payments.service';
import { TransactionsService } from '@modules/transactions/transactions.service';

import { CashfreeWebhookRequestDto } from '../dto/request/cashfree-payment-webhook.request.dto';

/** Cashfree events that represent a successfully captured payment. */
const CAPTURE_EVENTS = new Set(['PAYMENT_SUCCESS_WEBHOOK', 'ORDER_PAID']);
/** Cashfree events that represent a definitively failed payment. */
const FAILURE_EVENTS = new Set([
  'PAYMENT_FAILED_WEBHOOK',
  'PAYMENT_USER_DROPPED_WEBHOOK',
]);
/** Cashfree events that represent a refund status update. */
const REFUND_EVENTS = new Set(['REFUND_STATUS_WEBHOOK']);
/** Cashfree events that represent a dispute / chargeback status update. */
const DISPUTE_EVENTS = new Set(['DISPUTE_STATUS_WEBHOOK']);

const CASHFREE_DISPUTE_STATUS_MAP: Record<string, 'OPEN' | 'WON' | 'LOST'> = {
  DISPUTE_CREATED: 'OPEN',
  OPEN: 'OPEN',
  ACTION_REQUIRED: 'OPEN',
  UNDER_REVIEW: 'OPEN',
  CHARGEBACK_INITIATED: 'OPEN',
  DISPUTE_WON: 'WON',
  WON: 'WON',
  MERCHANT_WON: 'WON',
  CLOSED_IN_FAVOR_OF_MERCHANT: 'WON',
  DISPUTE_LOST: 'LOST',
  LOST: 'LOST',
  CUSTOMER_WON: 'LOST',
  CLOSED_IN_FAVOR_OF_CUSTOMER: 'LOST',
  CHARGEBACK_DEBITED: 'LOST',
};

/**
 * Processes inbound Cashfree webhook events.
 *
 * ## Responsibilities
 * - On `PAYMENT_SUCCESS_WEBHOOK` / `ORDER_PAID`: mark `PaymentOrder` PAID,
 *   record `Transaction`, and grant credits — atomically, in one `$transaction`.
 * - On `PAYMENT_FAILED_WEBHOOK` / `PAYMENT_USER_DROPPED_WEBHOOK`: mark `PaymentOrder` FAILED.
 * - All other events: acknowledged (200) and ignored.
 *
 * ## Idempotency
 * A pre-check via `TransactionsService.findByGatewayTransaction` avoids entering
 * the expensive `$transaction` for already-processed redeliveries. The
 * `@@unique([gateway, gatewayTransactionId])` constraint on `Transaction` is the
 * final correctness guard for concurrent redeliveries that slip through.
 */
@Injectable()
export class CashfreePaymentHandler extends BaseHandler {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly transactionsService: TransactionsService,
    private readonly paymentsService: PaymentsService,
  ) {
    super(logger);
  }

  canHandle(dto: CashfreeWebhookRequestDto): boolean {
    const eventType = dto.type ?? dto.event_type;
    return (
      Boolean(eventType) &&
      (CAPTURE_EVENTS.has(eventType!) ||
        FAILURE_EVENTS.has(eventType!) ||
        REFUND_EVENTS.has(eventType!) ||
        DISPUTE_EVENTS.has(eventType!))
    );
  }

  async handle(dto: CashfreeWebhookRequestDto): Promise<void> {
    const eventType = dto.type ?? dto.event_type;

    if (eventType && REFUND_EVENTS.has(eventType)) {
      await this.handleRefundWebhook(dto, eventType);
      return;
    }

    if (eventType && DISPUTE_EVENTS.has(eventType)) {
      await this.handleDisputeWebhook(dto, eventType);
      return;
    }

    const orderId = dto.data?.order?.order_id;
    const payment = dto.data?.payment;
    const paymentId = payment?.cf_payment_id
      ? String(payment.cf_payment_id)
      : undefined;

    const ctx = {
      event: eventType,
      paymentId,
      orderId,
      step: 'cashfree_payment_handler',
    };

    if (!orderId) {
      this.logger.warn('Cashfree webhook missing order ID', ctx);
      return;
    }

    // ── Failure path ────────────────────────────────────────────────────────
    if (eventType && FAILURE_EVENTS.has(eventType)) {
      await this.handlePaymentFailed(orderId, ctx);
      return;
    }

    // ── Capture path ────────────────────────────────────────────────────────
    if (!paymentId) {
      this.logger.warn('Cashfree capture webhook missing payment ID', ctx);
      return;
    }

    // 1. Cheap idempotency pre-check.
    const existing = await this.transactionsService.findByGatewayTransaction(
      PaymentGateway.CASHFREE,
      paymentId,
    );

    if (existing) {
      this.logger.debug('Cashfree webhook: payment already processed — skip', {
        ...ctx,
        transactionId: existing.id,
      });

      // Attach raw payload if not already recorded.
      const payloadObj = existing.rawPayload as Record<string, unknown> | null;
      if (!payloadObj || !('event_type' in payloadObj)) {
        await this.transactionsService.attachRawPayload(
          existing.id,
          dto as unknown as Record<string, unknown>,
        );
      }

      return;
    }

    // 2. Resolve PaymentOrder by gateway order ID.
    const order = await this.prisma.paymentOrder.findFirst({
      where: {
        gatewayOrderId: orderId,
        gateway: PaymentGateway.CASHFREE,
      },
      include: {
        plan: {
          select: { id: true, creditsGranted: true, validityDays: true },
        },
      },
    });

    if (!order) {
      this.logger.warn(
        'Cashfree webhook: PaymentOrder not found for gatewayOrderId',
        ctx,
      );
      return;
    }

    if (order.status === PaymentOrderStatus.PAID) {
      this.logger.debug(
        'Cashfree webhook: order already PAID — idempotent skip',
        ctx,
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
        gatewayPaymentId: paymentId,
        gatewayOrderId: orderId,
        ctx,
        rawPayload: dto as unknown as Record<string, unknown>,
      });
    } catch (error) {
      if (this.isDuplicate(error)) {
        this.logger.debug(
          'Cashfree webhook: concurrent delivery already processed payment',
          ctx,
        );
        return;
      }
      this.logger.error('Cashfree webhook: fulfillment failed', {
        ...ctx,
        err: serializeError(error),
      });
      throw error; // propagate -> Cashfree retries
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private helpers
  // ──────────────────────────────────────────────────────────────────────────

  private async handlePaymentFailed(
    gatewayOrderId: string,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.paymentOrder.updateMany({
        where: {
          gatewayOrderId,
          gateway: PaymentGateway.CASHFREE,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: PaymentOrderStatus.FAILED },
      });
      this.logger.log('Cashfree webhook: order marked FAILED', ctx);
    } catch (error) {
      this.logger.error('Cashfree webhook: failed to mark order FAILED', {
        ...ctx,
        err: serializeError(error),
      });
    }
  }

  private async handleRefundWebhook(
    dto: CashfreeWebhookRequestDto,
    eventType: string,
  ): Promise<void> {
    const refund = dto.data?.refund;
    const gatewayRefundId = refund?.cf_refund_id ?? refund?.refund_id;
    const ctx = {
      event: eventType,
      gatewayRefundId,
      paymentId: refund?.cf_payment_id,
      orderId: refund?.order_id ?? dto.data?.order?.order_id,
      refundStatus: refund?.refund_status,
      step: 'cashfree_refund_handler',
    };

    if (!gatewayRefundId) {
      this.logger.warn('Cashfree refund webhook missing refund ID', ctx);
      return;
    }

    if (refund?.refund_status?.toUpperCase() !== 'SUCCESS') {
      this.logger.debug(
        'Cashfree refund webhook not in SUCCESS status — skipping',
        ctx,
      );
      return;
    }

    const amountInSmallestUnit =
      typeof refund.refund_amount === 'number'
        ? Math.round(refund.refund_amount * 100)
        : 0;
    const rawTime = refund.created_at ?? dto.event_time;

    await this.paymentsService.processRefund({
      gateway: PaymentGateway.CASHFREE,
      gatewayRefundId,
      gatewayPaymentId: refund.cf_payment_id,
      gatewayOrderId: refund.order_id ?? dto.data?.order?.order_id,
      amount: amountInSmallestUnit,
      currency: refund.refund_currency,
      reason: refund.refund_note,
      occurredAt: rawTime ? DateUtil.parse(rawTime) : DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log('Cashfree webhook: refund processed', ctx);
  }

  private async handleDisputeWebhook(
    dto: CashfreeWebhookRequestDto,
    eventType: string,
  ): Promise<void> {
    const dispute = dto.data?.dispute;
    const normalizedStatus = dispute?.dispute_status?.toUpperCase() ?? '';
    const action = CASHFREE_DISPUTE_STATUS_MAP[normalizedStatus];
    const ctx = {
      event: eventType,
      disputeId: dispute?.dispute_id,
      disputeStatus: dispute?.dispute_status,
      paymentId: dispute?.cf_payment_id,
      orderId: dispute?.order_id ?? dto.data?.order?.order_id,
      step: 'cashfree_dispute_handler',
    };

    if (!dispute?.dispute_id) {
      this.logger.warn('Cashfree dispute webhook missing dispute_id', ctx);
      return;
    }

    if (!action) {
      this.logger.debug(
        'Cashfree dispute webhook status unmapped — skipping',
        ctx,
      );
      return;
    }

    const amountInSmallestUnit =
      typeof dispute.dispute_amount === 'number'
        ? Math.round(dispute.dispute_amount * 100)
        : undefined;
    const rawTime = dispute.created_at ?? dto.event_time;

    await this.paymentsService.processDispute({
      gateway: PaymentGateway.CASHFREE,
      gatewayDisputeId: dispute.dispute_id,
      action,
      gatewayPaymentId: dispute.cf_payment_id,
      gatewayOrderId: dispute.order_id ?? dto.data?.order?.order_id,
      amount: amountInSmallestUnit,
      currency: dispute.dispute_amount_currency,
      reason: dispute.reason_description,
      occurredAt: rawTime ? DateUtil.parse(rawTime) : DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log(`Cashfree webhook: dispute ${action} processed`, ctx);
  }

  private isDuplicate(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
