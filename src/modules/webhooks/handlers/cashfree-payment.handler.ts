import { Injectable } from '@nestjs/common';
import {
  DisputeType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  PaymentRefundType,
  Prisma,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseHandler } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { PaymentsService } from '@modules/payments/payments.service';
import { fromGatewayUnitAmount } from '@modules/payments/utils/currency-units.utils';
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
const DISPUTE_EVENTS = new Set([
  'DISPUTE_CREATED',
  'DISPUTE_UPDATED',
  'DISPUTE_CLOSED',
  'DISPUTE_STATUS_WEBHOOK',
]);

type CashfreeDisputeAction = 'OPEN' | 'UPDATE' | 'WON' | 'LOST';

const CASHFREE_DISPUTE_STATUS_MAP = new Map<string, CashfreeDisputeAction>([
  ['DISPUTE_CREATED', 'OPEN'],
  ['OPEN', 'OPEN'],
  ['ACTION_REQUIRED', 'OPEN'],
  ['CHARGEBACK_CREATED', 'OPEN'],
  ['CHARGEBACK_INITIATED', 'OPEN'],
  ['DISPUTE_DOCS_RECEIVED', 'UPDATE'],
  ['DISPUTE_UNDER_REVIEW', 'UPDATE'],
  ['DISPUTE_INSUFFICIENT_EVIDENCE', 'UPDATE'],
  ['UNDER_REVIEW', 'UPDATE'],
  ['CHARGEBACK_UNDER_REVIEW', 'UPDATE'],
  ['PRE_ARBITRATION', 'UPDATE'],
  ['ARBITRATION', 'UPDATE'],
  ['DISPUTE_MERCHANT_WON', 'WON'],
  ['DISPUTE_WON', 'WON'],
  ['WON', 'WON'],
  ['MERCHANT_WON', 'WON'],
  ['CLOSED_IN_FAVOR_OF_MERCHANT', 'WON'],
  ['DISPUTE_MERCHANT_LOST', 'LOST'],
  ['DISPUTE_MERCHANT_ACCEPTED', 'LOST'],
  ['DISPUTE_LOST', 'LOST'],
  ['LOST', 'LOST'],
  ['CUSTOMER_WON', 'LOST'],
  ['CLOSED_IN_FAVOR_OF_CUSTOMER', 'LOST'],
  ['CHARGEBACK_DEBITED', 'LOST'],
]);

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
      await this.prisma.$transaction(async (tx) => {
        const pendingOrders = await tx.paymentOrder.findMany({
          where: {
            gatewayOrderId,
            gateway: PaymentGateway.CASHFREE,
            status: PaymentOrderStatus.PENDING,
          },
          select: { id: true, amount: true },
        });

        const updated = await tx.paymentOrder.updateMany({
          where: {
            gatewayOrderId,
            gateway: PaymentGateway.CASHFREE,
            status: PaymentOrderStatus.PENDING,
          },
          data: { status: PaymentOrderStatus.FAILED },
        });

        if (updated.count > 0 && pendingOrders.length > 0) {
          for (const pendingOrder of pendingOrders) {
            await this.paymentsService.recordOrderEvent(tx, {
              paymentOrderId: pendingOrder.id,
              eventType: PaymentOrderEventType.PAYMENT_FAILED,
              previousStatus: PaymentOrderStatus.PENDING,
              newStatus: PaymentOrderStatus.FAILED,
              gatewayEventId: gatewayOrderId,
              amount: pendingOrder.amount,
              metadata: {
                source: 'cashfree_webhook',
                event: ctx.event ?? null,
              },
            });
          }
        }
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
        ? fromGatewayUnitAmount(
            refund.refund_amount,
            refund.refund_currency,
            'decimal',
          )
        : 0;
    const rawTime = refund.created_at ?? dto.event_time;
    const refundType =
      refund.refund_type?.toUpperCase() === 'AUTOMATIC'
        ? PaymentRefundType.AUTOMATIC
        : PaymentRefundType.MERCHANT_INITIATED;

    await this.paymentsService.processRefund({
      gateway: PaymentGateway.CASHFREE,
      gatewayRefundId,
      gatewayPaymentId: refund.cf_payment_id,
      gatewayOrderId: refund.order_id ?? dto.data?.order?.order_id,
      amount: amountInSmallestUnit,
      currency: refund.refund_currency,
      reason: refund.refund_note,
      refundType,
      gatewayStatus: refund.refund_status,
      acquirerRef: refund.refund_arn,
      occurredAt: this.parseWebhookTimestamp(rawTime) ?? DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log('Cashfree webhook: refund processed', ctx);
  }

  private async handleDisputeWebhook(
    dto: CashfreeWebhookRequestDto,
    eventType: string,
  ): Promise<void> {
    const dispute = dto.data?.dispute;
    const orderDetails = dto.data?.order_details;
    const normalizedStatus = dispute?.dispute_status?.toUpperCase() ?? '';
    const mappedAction = CASHFREE_DISPUTE_STATUS_MAP.get(normalizedStatus);
    const action: CashfreeDisputeAction | undefined =
      mappedAction ??
      (eventType === 'DISPUTE_CREATED'
        ? 'OPEN'
        : eventType === 'DISPUTE_UPDATED'
          ? 'UPDATE'
          : undefined);
    const gatewayPaymentId =
      orderDetails?.cf_payment_id ?? dispute?.cf_payment_id;
    const gatewayOrderId =
      orderDetails?.order_id ?? dispute?.order_id ?? dto.data?.order?.order_id;
    const ctx = {
      event: eventType,
      disputeId: dispute?.dispute_id,
      disputeStatus: dispute?.dispute_status,
      paymentId: gatewayPaymentId,
      orderId: gatewayOrderId,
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

    const rawDisputeType = (
      dispute.dispute_type ?? normalizedStatus
    ).toUpperCase();
    const disputeType = rawDisputeType.includes('PRE_ARB')
      ? DisputeType.PRE_ARBITRATION
      : rawDisputeType.includes('ARBITRATION')
        ? DisputeType.ARBITRATION
        : DisputeType.CHARGEBACK;

    const amountInSmallestUnit =
      typeof dispute.dispute_amount === 'number'
        ? fromGatewayUnitAmount(
            dispute.dispute_amount,
            dispute.dispute_amount_currency,
            'decimal',
          )
        : undefined;
    const rawTime = dispute.created_at ?? dto.event_time;

    await this.paymentsService.processDispute({
      gateway: PaymentGateway.CASHFREE,
      gatewayDisputeId: dispute.dispute_id,
      action,
      gatewayPaymentId,
      gatewayOrderId,
      amount: amountInSmallestUnit,
      currency: dispute.dispute_amount_currency,
      reason: dispute.reason_description ?? dispute.reason_code,
      disputeType,
      gatewayStatus: dispute.dispute_status ?? eventType,
      paymentMethod: orderDetails?.payment_group,
      respondBy: this.parseWebhookTimestamp(dispute.respond_by),
      occurredAt: this.parseWebhookTimestamp(rawTime) ?? DateUtil.now(),
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    this.logger.log(`Cashfree webhook: dispute ${action} processed`, ctx);
  }

  private parseWebhookTimestamp(rawTime?: string): Date | undefined {
    if (!rawTime) {
      return undefined;
    }
    try {
      const parsed = DateUtil.parse(rawTime);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    } catch {
      return undefined;
    }
  }

  private isDuplicate(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
