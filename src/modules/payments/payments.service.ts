import { randomBytes } from 'crypto';

import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AuthCredentialType,
  CreditSource,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  Prisma,
  SubscriptionPlanStatus,
  TransactionChannel,
  TransactionEnvironment,
  TransactionStatus,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import {
  computePromotionalPricing,
  isRouteEligibleForAmount,
} from '@common/utils/pricing.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { runInTransactionWithPostCommit } from '@infrastructure/database/transaction.utils';
import { IpGeolocationService } from '@infrastructure/ip-geolocation';
import { AuditActionType } from '@modules/audit/dto';
import { CreditsService } from '@modules/credits/credits.service';
import { IdentitiesService } from '@modules/identities/identities.service';
import {
  SubscriptionPlanNotFoundException,
  SubscriptionPlanPriceNotFoundException,
} from '@modules/subscriptions/application/exceptions';
import { TransactionsService } from '@modules/transactions/transactions.service';

import {
  GatewayNotAvailableException,
  OrderNotFoundException,
} from './application/exceptions';
import {
  CreateOrderRequestDto,
  CreateOrderResponseDto,
  ListPaymentDisputesQueryDto,
  OrderStatusResponseDto,
  PaginatedPaymentDisputesResponseDto,
  PaymentOrderTimelineResponseDto,
  VerifyOrderRequestDto,
  VerifyOrderResponseDto,
} from './dto';
import { PAYMENT_COMPLETED_EVENT, PaymentCompletedEvent } from './events';
import { CashfreeGateway } from './gateways/cashfree/cashfree.gateway';
import {
  GatewayOrderStatus,
  PaymentGatewayAdapter,
} from './gateways/payment-gateway.interface';
import { RazorpayGateway } from './gateways/razorpay/razorpay.gateway';
import { StripeGateway } from './gateways/stripe/stripe.gateway';
import {
  PaymentLifecycleService,
  ProcessDisputeParams,
  ProcessRefundParams,
  RecordOrderEventParams,
} from './payment-lifecycle.service';
import {
  internalAmountToMajorDecimal,
  isCurrencySupportedByGateway,
} from './utils/currency-units.utils';

/** Grace period and cooldown (in seconds) between gateway self-heal polls. */
const SELF_HEAL_COOLDOWN_SECONDS = 15;

/**
 * Orchestrates the web payment checkout, status polling, client-side
 * verification, and order fulfillment, delegating post-capture refund/dispute
 * lifecycle workflows to `PaymentLifecycleService`.
 */
@Injectable()
export class PaymentsService extends BaseService {
  /** Map from gateway enum value → adapter instance. Built at construction time. */
  private readonly gatewayMap: Map<string, PaymentGatewayAdapter>;

  private readonly isProduction: boolean;

  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly creditsService: CreditsService,
    private readonly transactionsService: TransactionsService,
    private readonly ipGeolocationService: IpGeolocationService,
    private readonly identitiesService: IdentitiesService,
    private readonly identityCryptoService: IdentityCryptoService,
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

  // ────────────────────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────────────────────

  /**
   * Creates a backend-side order and a gateway-side order, then returns the
   * checkout action the frontend needs to open the payment UI.
   *
   * Country resolution:
   *   1. User's `countryCode` on the `User` row (set at registration from phone).
   *   2. IP-geolocation lookup on `clientIp` as a fallback.
   *   3. `DEFAULT_COUNTRY_CODE` env var (default: "US") as the last resort.
   *
   * Regional pricing is used only when both a `SubscriptionPlanPrice` and an eligible
   * enabled `PaymentGatewayRoute` exist for the resolved country; otherwise checkout
   * falls back cleanly to `DEFAULT_COUNTRY_CODE` (`US` / `USD`).
   *
   * @param userId    - Authenticated user's ULID.
   * @param dto       - Only contains `planId`; amount is derived server-side.
   * @param clientIp  - Used for country fallback when user has no countryCode.
   * @returns         - Full order response including checkout action.
   */
  async createOrder(
    userId: string,
    dto: CreateOrderRequestDto,
    clientIp?: string,
  ): Promise<CreateOrderResponseDto> {
    const ctx = { userId, planId: dto.planId, step: 'create_order' };

    // 1. Resolve country code for pricing and routing.
    const countryCode = await this.resolveCountryCode(userId, clientIp);

    // 2. Load active plan and resolve paired price + enabled gateway route.
    const plan = await this.loadActivePlan(dto.planId);
    const {
      planPrice,
      gateway,
      amountInSmallestUnit,
      originalAmountInSmallestUnit,
      discountAmountInSmallestUnit,
      effectiveCountryCode,
    } = await this.resolvePriceAndGateway(dto.planId, countryCode);

    const adapter = this.gatewayMap.get(gateway.gateway);

    if (!adapter) {
      this.logger.error('No adapter registered for gateway', {
        ...ctx,
        gateway: gateway.gateway,
        step: 'resolve_adapter',
      });
      throw new GatewayNotAvailableException(effectiveCountryCode);
    }

    // 3. Resolve user contact info for prefill (best-effort — never blocks the order).
    const userContact = await this.resolveUserContact(userId, dto.contact);

    // 4. Generate a unique receipt reference for the gateway order;
    //    we insert the PaymentOrder row after the gateway responds with gatewayOrderId.
    const receipt = this.generateReceipt();

    // 5. Call the gateway.
    this.logger.debug('Creating gateway order', {
      ...ctx,
      gateway: gateway.gateway,
      amount: amountInSmallestUnit,
      currency: planPrice.currencyCode,
    });

    const gatewayResult = await adapter.createOrder({
      amount: amountInSmallestUnit,
      currency: planPrice.currencyCode,
      receipt,
      userId,
      userContact: userContact?.phone,
      userName: userContact?.name,
      planName: plan.name,
      planDescription: plan.description ?? undefined,
    });

    // 6. Persist the PaymentOrder and atomic ORDER_CREATED timeline event.
    const phoneCred = await this.prisma.authCredential?.findFirst?.({
      where: {
        userId,
        type: AuthCredentialType.PHONE,
        deletedAt: null,
      },
      select: { valueHash: true },
    });
    const userPhoneHash = phoneCred?.valueHash ?? null;

    const order = await this.prisma.$transaction(async (tx) => {
      const created = await tx.paymentOrder.create({
        data: {
          userId,
          userPhoneHash,
          planId: dto.planId,
          amount: amountInSmallestUnit,
          originalAmount: originalAmountInSmallestUnit,
          discountAmount: discountAmountInSmallestUnit,
          currency: planPrice.currencyCode,
          countryCode: effectiveCountryCode,
          gateway: gateway.gateway,
          status: PaymentOrderStatus.PENDING,
          gatewayOrderId: gatewayResult.gatewayOrderId,
          gatewayCreatedAt: gatewayResult.gatewayCreatedAt,
        },
        select: { id: true },
      });

      await this.paymentLifecycleService.recordOrderEvent(tx, {
        paymentOrderId: created.id,
        eventType: PaymentOrderEventType.ORDER_CREATED,
        previousStatus: null,
        newStatus: PaymentOrderStatus.PENDING,
        gatewayEventId: gatewayResult.gatewayOrderId,
        amount: amountInSmallestUnit,
        occurredAt: gatewayResult.gatewayCreatedAt ?? DateUtil.now(),
        metadata: {
          gateway: gateway.gateway,
          planId: dto.planId,
          currency: planPrice.currencyCode,
          countryCode: effectiveCountryCode,
        },
      });

      return created;
    });

    this.emitAuditLog({
      actionType: AuditActionType.PAYMENT_ORDER_CREATED,
      userId,
      resourceId: order.id,
      metadata: {
        gateway: gateway.gateway,
        planId: dto.planId,
        amount: amountInSmallestUnit,
        originalAmount: originalAmountInSmallestUnit,
        discountAmount: discountAmountInSmallestUnit,
        currency: planPrice.currencyCode,
        countryCode: effectiveCountryCode,
      },
    });

    this.logger.event(LOG_EVENT.SUBSCRIPTION_PURCHASE_INITIATED, {
      ...ctx,
      orderId: order.id,
      gateway: gateway.gateway,
      amount: amountInSmallestUnit,
    });

    return {
      orderId: order.id,
      provider: gateway.gateway,
      status: PaymentOrderStatus.PENDING,
      amount: amountInSmallestUnit,
      currency: planPrice.currencyCode,
      action: gatewayResult.action,
    };
  }

  /**
   * Returns the current status of a payment order, scoped to the authenticated user.
   *
   * The frontend polls this after the checkout closes and proceeds only on PAID.
   *
   * @param userId   - Owner check — 404 if the order doesn't belong to this user.
   * @param orderId  - Internal PaymentOrder ULID.
   */
  async getOrderStatus(
    userId: string,
    orderId: string,
  ): Promise<OrderStatusResponseDto> {
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id: orderId, userId },
      select: {
        id: true,
        userId: true,
        planId: true,
        amount: true,
        currency: true,
        countryCode: true,
        gateway: true,
        gatewayOrderId: true,
        status: true,
        updatedAt: true,
        plan: { select: { id: true, creditsGranted: true } },
        transaction: { select: { creditsGranted: true } },
      },
    });

    if (!order) {
      this.logger.warn('Order not found', {
        userId,
        orderId,
        step: 'get_order_status',
      });
      throw new OrderNotFoundException();
    }

    if (order.status === PaymentOrderStatus.PENDING) {
      return this.selfHealPendingOrder(order);
    }

    return {
      status: order.status,
      creditsGranted: order.transaction?.creditsGranted ?? null,
    };
  }

  /**
   * Self-heals a `PENDING` order during status polling if the webhook or
   * client-side `verify` call was missed.
   *
   * Enforces a 15-second grace period after order creation and a 15-second
   * cooldown between gateway polls using an atomic `updatedAt` claim so
   * high-frequency frontend polling cannot hammer the gateway API.
   */
  private async selfHealPendingOrder(order: {
    id: string;
    userId: string | null;
    planId: string;
    amount: number;
    currency: string;
    countryCode: string;
    gateway: PaymentGateway;
    gatewayOrderId: string;
    status: PaymentOrderStatus;
    updatedAt: Date;
    plan: { id: string; creditsGranted: number };
  }): Promise<OrderStatusResponseDto> {
    const now = DateUtil.now();
    const elapsedMs = now.getTime() - order.updatedAt.getTime();
    if (elapsedMs < SELF_HEAL_COOLDOWN_SECONDS * 1000) {
      return { status: order.status, creditsGranted: null };
    }

    const adapter = this.gatewayMap.get(order.gateway);
    if (!adapter) {
      return { status: order.status, creditsGranted: null };
    }

    // Claim the cooldown window atomically so concurrent polls skip duplicate gateway calls.
    const claimed = await this.prisma.paymentOrder.updateMany({
      where: {
        id: order.id,
        status: PaymentOrderStatus.PENDING,
        updatedAt: order.updatedAt,
      },
      data: { updatedAt: now },
    });

    if (claimed.count === 0) {
      const latest = await this.prisma.paymentOrder.findFirst({
        where: { id: order.id, userId: order.userId },
        select: {
          status: true,
          transaction: { select: { creditsGranted: true } },
        },
      });
      return {
        status: latest?.status ?? order.status,
        creditsGranted: latest?.transaction?.creditsGranted ?? null,
      };
    }

    try {
      const summary = adapter.fetchOrderSummary
        ? await adapter.fetchOrderSummary(order.gatewayOrderId)
        : {
            status: await adapter.fetchOrderStatus(order.gatewayOrderId),
            capturedPaymentId: null,
          };

      if (summary.status === GatewayOrderStatus.CAPTURED) {
        const capturedPaymentId =
          summary.capturedPaymentId ??
          (await adapter.fetchCapturedPaymentId?.(order.gatewayOrderId)) ??
          order.gatewayOrderId;

        const creditsGranted = await this.fulfil({
          order,
          gatewayPaymentId: capturedPaymentId,
          gatewayOrderId: order.gatewayOrderId,
          ctx: {
            userId: order.userId,
            orderId: order.id,
            gateway: order.gateway,
            step: 'self_heal_order_status',
          },
          rawPayload: {
            gateway: order.gateway,
            method: 'status_poll_self_heal',
          },
        });

        return { status: PaymentOrderStatus.PAID, creditsGranted };
      }

      if (
        summary.status === GatewayOrderStatus.FAILED ||
        summary.status === GatewayOrderStatus.CANCELLED
      ) {
        await this.prisma.$transaction(async (tx) => {
          const updated = await tx.paymentOrder.updateMany({
            where: { id: order.id, status: PaymentOrderStatus.PENDING },
            data: { status: PaymentOrderStatus.FAILED },
          });
          if (!updated || updated.count > 0) {
            await this.paymentLifecycleService.recordOrderEvent(tx, {
              paymentOrderId: order.id,
              eventType: PaymentOrderEventType.PAYMENT_FAILED,
              previousStatus: PaymentOrderStatus.PENDING,
              newStatus: PaymentOrderStatus.FAILED,
              gatewayEventId: order.gatewayOrderId,
              amount: order.amount,
              metadata: { source: 'self_heal', gatewayStatus: summary.status },
            });
          }
        });
        if (order.userId) {
          this.emitAuditLog({
            actionType: AuditActionType.PAYMENT_FAILED,
            userId: order.userId,
            resourceId: order.id,
            metadata: {
              gateway: order.gateway,
              gatewayOrderId: order.gatewayOrderId,
              amount: order.amount,
              source: 'self_heal',
              gatewayStatus: summary.status,
            },
          });
        }
        this.logger.log('Self-heal: order marked FAILED from gateway status', {
          userId: order.userId,
          orderId: order.id,
          gateway: order.gateway,
          gatewayStatus: summary.status,
          step: 'self_heal_order_failed',
        });
        return { status: PaymentOrderStatus.FAILED, creditsGranted: null };
      }
    } catch (error) {
      this.logger.warn('Self-heal: failed to poll gateway for pending order', {
        userId: order.userId,
        orderId: order.id,
        gateway: order.gateway,
        step: 'self_heal_order_error',
        err: serializeError(error),
      });
    }

    return { status: order.status, creditsGranted: null };
  }

  /**
   * Verifies the client-side payment proof/signature via the order's gateway adapter and
   * fulfils the order if valid.
   *
   * This is the **client-side shortcut** — it saves waiting for the webhook
   * in the happy path. The webhook remains the authoritative source of truth,
   * but if both arrive the `@@unique([gateway, gatewayTransactionId])` constraint
   * on `Transaction` prevents double-granting.
   *
   * Idempotent: if the order is already PAID (webhook arrived first),
   * returns the existing `creditsGranted` without re-granting.
   *
   * @throws {UnauthorizedException} When the gateway signature or verification check fails.
   * @throws {OrderNotFoundException} When the order doesn't exist or isn't owned by the user.
   */
  async verifyPayment(
    userId: string,
    orderId: string,
    dto: VerifyOrderRequestDto,
  ): Promise<VerifyOrderResponseDto> {
    const ctx = { userId, orderId, step: 'verify_payment' };

    // 1. Load the order (owner check).
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id: orderId, userId },
      include: {
        plan: {
          select: { id: true, creditsGranted: true },
        },
        transaction: { select: { creditsGranted: true } },
      },
    });

    if (!order) {
      this.logger.warn('Verify payment: order not found', ctx);
      throw new OrderNotFoundException();
    }

    // 2. Idempotency: already paid by webhook → return without re-granting.
    if (order.status === PaymentOrderStatus.PAID) {
      this.logger.debug(
        'Verify payment: order already paid — idempotent skip',
        ctx,
      );
      return {
        status: PaymentOrderStatus.PAID,
        creditsGranted: order.transaction?.creditsGranted ?? null,
      };
    }

    if (order.status !== PaymentOrderStatus.PENDING) {
      this.logger.warn('Verify payment: order is not pending', {
        ...ctx,
        status: order.status,
        step: 'validate_order_status',
      });
      throw new BadRequestException(
        `Order cannot be verified in status ${order.status}`,
      );
    }

    // 3. Verify signature or gateway status.
    const adapter = this.gatewayMap.get(order.gateway);
    if (!adapter) {
      throw new GatewayNotAvailableException(order.countryCode);
    }

    if (
      order.gateway === PaymentGateway.CASHFREE ||
      order.gateway === PaymentGateway.STRIPE
    ) {
      const summary = adapter.fetchOrderSummary
        ? await adapter.fetchOrderSummary(order.gatewayOrderId)
        : {
            status: await adapter.fetchOrderStatus(order.gatewayOrderId),
            capturedPaymentId: null,
          };

      if (summary.status !== GatewayOrderStatus.CAPTURED) {
        this.logger.warn('Verify payment: gateway order not captured', {
          ...ctx,
          gateway: order.gateway,
          orderStatus: summary.status,
          step: 'verify_gateway_status',
        });
        throw new UnauthorizedException(
          'Payment has not been completed or verified',
        );
      }

      const capturedPaymentId =
        summary.capturedPaymentId ??
        (await adapter.fetchCapturedPaymentId?.(order.gatewayOrderId)) ??
        order.gatewayOrderId;

      const creditsGranted = await this.fulfil({
        order,
        gatewayPaymentId: capturedPaymentId,
        gatewayOrderId: order.gatewayOrderId,
        ctx,
        rawPayload: { gateway: order.gateway, method: 'client_verify_poll' },
      });

      return { status: PaymentOrderStatus.PAID, creditsGranted };
    }

    if (
      !dto.razorpay_order_id ||
      !dto.razorpay_payment_id ||
      !dto.razorpay_signature
    ) {
      throw new UnauthorizedException(
        'Missing Razorpay verification credentials',
      );
    }

    if (dto.razorpay_order_id !== order.gatewayOrderId) {
      this.logger.warn('Verify payment: gateway order ID mismatch', {
        ...ctx,
        expectedOrderId: order.gatewayOrderId,
        providedOrderId: dto.razorpay_order_id,
        step: 'verify_order_binding',
      });
      throw new UnauthorizedException('Invalid payment order reference');
    }

    const signatureValid = adapter.verifySignature({
      gatewayOrderId: order.gatewayOrderId,
      gatewayPaymentId: dto.razorpay_payment_id,
      signature: dto.razorpay_signature,
    });

    if (!signatureValid) {
      this.logger.warn('Verify payment: invalid signature', {
        ...ctx,
        gateway: order.gateway,
        step: 'verify_signature',
      });
      throw new UnauthorizedException('Invalid payment signature');
    }

    // 4. Fulfil atomically.
    const creditsGranted = await this.fulfil({
      order,
      gatewayPaymentId: dto.razorpay_payment_id,
      gatewayOrderId: order.gatewayOrderId,
      ctx,
      rawPayload: dto as unknown as Record<string, unknown>,
    });

    return { status: PaymentOrderStatus.PAID, creditsGranted };
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Internal fulfillment (shared by verifyPayment and reconciliation)
  // ────────────────────────────────────────────────────────────────────────────

  /**
   * Atomically marks the order PAID, writes the Transaction, and grants credits.
   *
   * Called from `verifyPayment` (client-side shortcut), payment webhook handlers, and
   * `PaymentsReconciliationService` (cron-based recovery).
   *
   * Idempotency: a duplicate `(gateway, gatewayTransactionId)` on `Transaction`
   * surfaces as Prisma P2002 — caught here and treated as an already-processed event.
   */
  async fulfil(params: {
    order: {
      id: string;
      userId: string | null;
      planId: string;
      plan: { id: string; creditsGranted: number };
      amount: number;
      currency: string;
      countryCode: string;
      gateway: PaymentGateway;
    };
    gatewayPaymentId: string;
    gatewayOrderId: string;
    ctx: Record<string, unknown>;
    rawPayload?: Record<string, unknown>;
  }): Promise<number> {
    const { order, gatewayPaymentId, gatewayOrderId, ctx, rawPayload } = params;

    const environment = this.isProduction
      ? TransactionEnvironment.PRODUCTION
      : TransactionEnvironment.SANDBOX;

    let creditsGranted: number;

    try {
      await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        // Mark order PAID — idempotent via conditional update.
        await tx.paymentOrder.update({
          where: { id: order.id, status: PaymentOrderStatus.PENDING },
          data: { status: PaymentOrderStatus.PAID },
        });

        // Record the Transaction (unique constraint guards against double-grant).
        const transaction = await this.transactionsService.record(
          {
            userId: order.userId ?? undefined,
            gateway: order.gateway,
            gatewayTransactionId: gatewayPaymentId,
            gatewayEventId: gatewayOrderId,
            status: TransactionStatus.COMPLETED,
            environment,
            channel: TransactionChannel.WEB,
            productId: order.planId,
            creditsGranted: order.plan.creditsGranted,
            amount: internalAmountToMajorDecimal(order.amount, order.currency),
            currency: order.currency,
            countryCode: order.countryCode,
            occurredAt: DateUtil.now().toISOString(),
            rawPayload,
          },
          tx,
        );

        // Link transaction back to order.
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
          metadata: { gateway: order.gateway, gatewayOrderId },
        });

        creditsGranted = order.plan.creditsGranted;
      });
    } catch (error) {
      // P2002 on Transaction = the webhook already processed this payment.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Fulfil: concurrent redelivery already processed',
          ctx,
        );
        const existing = await this.prisma.paymentOrder.findUnique({
          where: { id: order.id },
          select: { transaction: { select: { creditsGranted: true } } },
        });
        return (
          existing?.transaction?.creditsGranted ?? order.plan.creditsGranted
        );
      }
      // P2025 on the conditional update = order already paid (race with webhook).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        this.logger.debug('Fulfil: order already paid — idempotent skip', ctx);
        const existing = await this.prisma.paymentOrder.findUnique({
          where: { id: order.id },
          select: { transaction: { select: { creditsGranted: true } } },
        });
        return (
          existing?.transaction?.creditsGranted ?? order.plan.creditsGranted
        );
      }
      this.logger.error('Fulfil: atomic transaction failed', {
        ...ctx,
        step: 'fulfil_transaction',
        err: serializeError(error),
      });
      throw error;
    }

    // Emit domain event AFTER the DB transaction commits.
    if (order.userId) {
      this.eventEmitter.emit(
        PAYMENT_COMPLETED_EVENT,
        new PaymentCompletedEvent(
          order.userId,
          order.id,
          creditsGranted!,
          order.amount,
          order.currency,
        ),
      );
    }

    this.logger.event(LOG_EVENT.SUBSCRIPTION_PURCHASE_COMPLETED, {
      ...ctx,
      orderId: order.id,
      userId: order.userId,
      creditsGranted: creditsGranted!,
      gateway: order.gateway,
    });

    return creditsGranted!;
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Refunds, Chargebacks & Timeline Delegation
  // ────────────────────────────────────────────────────────────────────────────

  async processRefund(params: ProcessRefundParams): Promise<void> {
    return this.paymentLifecycleService.processRefund(params);
  }

  async processDispute(params: ProcessDisputeParams): Promise<void> {
    return this.paymentLifecycleService.processDispute(params);
  }

  async getOrderTimeline(
    orderId: string,
  ): Promise<PaymentOrderTimelineResponseDto> {
    return this.paymentLifecycleService.getOrderTimeline(orderId);
  }

  async listDisputes(
    query: ListPaymentDisputesQueryDto,
  ): Promise<PaginatedPaymentDisputesResponseDto> {
    return this.paymentLifecycleService.listDisputes(query);
  }

  async recordOrderEvent(
    client: Prisma.TransactionClient | PrismaService,
    params: RecordOrderEventParams,
  ): Promise<void> {
    return this.paymentLifecycleService.recordOrderEvent(client, params);
  }

  async resolveDisputeByAdmin(params: {
    disputeId: string;
    outcome: 'WON' | 'LOST';
    reason: string;
    gatewayNote?: string;
    restoreAccountHold?: boolean;
    adminActorId: string;
  }) {
    return this.paymentLifecycleService.resolveDisputeByAdmin(params);
  }

  async liftDisputeHoldByAdmin(params: {
    disputeId: string;
    reason: string;
    adminActorId: string;
  }) {
    return this.paymentLifecycleService.liftDisputeHoldByAdmin(params);
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Private helpers
  // ────────────────────────────────────────────────────────────────────────────

  private async resolveCountryCode(
    userId: string,
    clientIp?: string,
  ): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { countryCode: true },
    });

    if (user?.countryCode) return user.countryCode;

    if (clientIp) {
      try {
        const countryCode =
          await this.ipGeolocationService.getCountryCodeByIp(clientIp);
        if (countryCode) return countryCode;
      } catch {
        // IP lookup is best-effort; fall through to env default.
      }
    }

    return this.configService.get<string>('DEFAULT_COUNTRY_CODE', 'US');
  }

  private async loadActivePlan(planId: string) {
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { id: planId, status: SubscriptionPlanStatus.ACTIVE },
      select: {
        id: true,
        name: true,
        description: true,
        creditsGranted: true,
      },
    });

    if (!plan) {
      this.logger.warn('Create order: plan not found or inactive', {
        planId,
        step: 'load_active_plan',
      });
      throw new SubscriptionPlanNotFoundException();
    }

    return plan;
  }

  /**
   * Resolves a paired regional `SubscriptionPlanPrice` and highest-priority enabled
   * `PaymentGatewayRoute`. Local pricing is used only when both an explicit plan price
   * and an amount-eligible enabled gateway route exist for `candidateCountryCode`;
   * otherwise checkout falls back to `DEFAULT_COUNTRY_CODE` (`US`).
   */
  private async resolvePriceAndGateway(
    planId: string,
    candidateCountryCode: string,
  ) {
    const normalizedCountryCode = candidateCountryCode.toUpperCase();
    const defaultCountryCode = (
      this.configService.get<string>('DEFAULT_COUNTRY_CODE') ?? 'US'
    ).toUpperCase();

    const targetCodes =
      normalizedCountryCode === defaultCountryCode
        ? [defaultCountryCode]
        : [normalizedCountryCode, defaultCountryCode];

    const [prices, routes] = await Promise.all([
      this.prisma.subscriptionPlanPrice.findMany({
        where: {
          planId,
          countryCode: { in: targetCodes },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          originalPrice: true,
          discountedPrice: true,
          discountStartsAt: true,
          discountEndsAt: true,
          currencyCode: true,
          countryCode: true,
        },
      }),
      this.prisma.paymentGatewayRoute.findMany({
        where: {
          countryCode: { in: targetCodes },
          enabled: true,
        },
        orderBy: { priority: 'asc' },
        select: {
          gateway: true,
          priority: true,
          countryCode: true,
          minAmount: true,
          maxAmount: true,
        },
      }),
    ]);

    const now = new Date();

    if (normalizedCountryCode !== defaultCountryCode) {
      const candidatePrice = prices.find(
        (p) => p.countryCode.toUpperCase() === normalizedCountryCode,
      );

      if (candidatePrice) {
        const candidateAmounts = computePromotionalPricing(candidatePrice, now);
        const candidateRoute = routes.find(
          (r) =>
            r.countryCode.toUpperCase() === normalizedCountryCode &&
            isCurrencySupportedByGateway(
              r.gateway,
              candidatePrice.currencyCode,
            ) &&
            isRouteEligibleForAmount(r, candidateAmounts.amountInSmallestUnit),
        );

        if (candidateRoute) {
          return {
            planPrice: candidatePrice,
            gateway: candidateRoute,
            ...candidateAmounts,
            effectiveCountryCode: candidatePrice.countryCode.toUpperCase(),
          };
        }
      }
    }

    const defaultPrice = prices.find(
      (p) => p.countryCode.toUpperCase() === defaultCountryCode,
    );

    if (!defaultPrice) {
      this.logger.warn('Create order: no price for country', {
        planId,
        countryCode: normalizedCountryCode,
        defaultCountryCode,
        step: 'load_plan_price',
      });
      throw new SubscriptionPlanPriceNotFoundException();
    }

    const defaultAmounts = computePromotionalPricing(defaultPrice, now);
    const defaultRoute = routes.find(
      (r) =>
        r.countryCode.toUpperCase() === defaultCountryCode &&
        isCurrencySupportedByGateway(r.gateway, defaultPrice.currencyCode) &&
        isRouteEligibleForAmount(r, defaultAmounts.amountInSmallestUnit),
    );

    if (!defaultRoute) {
      this.logger.warn('No gateway route available', {
        countryCode: normalizedCountryCode,
        defaultCountryCode,
        amount: defaultAmounts.amountInSmallestUnit,
        step: 'select_gateway',
      });
      throw new GatewayNotAvailableException(defaultCountryCode);
    }

    return {
      planPrice: defaultPrice,
      gateway: defaultRoute,
      ...defaultAmounts,
      effectiveCountryCode: defaultPrice.countryCode.toUpperCase(),
    };
  }

  private async resolveUserContact(
    userId: string,
    overrideContact?: string,
  ): Promise<{ phone?: string; name?: string } | null> {
    try {
      const [profile, phone] = await Promise.all([
        this.prisma.userProfile.findUnique({
          where: { userId },
          select: { firstName: true },
        }),
        overrideContact?.trim()
          ? Promise.resolve(overrideContact.trim())
          : this.identitiesService.getUserPhoneNumber(userId),
      ]);

      const decryptedName = profile?.firstName
        ? ((await this.identityCryptoService.decryptText(
            profile.firstName,
            CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
          )) ?? undefined)
        : undefined;

      return {
        name: decryptedName,
        phone: phone ?? undefined,
      };
    } catch (error) {
      this.logger.warn('Failed to resolve user contact for prefill', {
        userId,
        step: 'resolve_user_contact',
        error: serializeError(error),
      });
      return null;
    }
  }

  /**
   * Generates a cryptographically secure, unique receipt identifier for the payment gateway.
   * Format: `rcpt_<timestamp_ms>_<16_hex_chars>` (35 characters total).
   * Complies with Razorpay's 40-character maximum and Cashfree's 50-character maximum limit.
   */
  private generateReceipt(): string {
    return `rcpt_${DateUtil.now().getTime()}_${randomBytes(8).toString('hex')}`;
  }
}
