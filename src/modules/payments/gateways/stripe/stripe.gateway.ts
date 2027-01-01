import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentGateway } from '@prisma/client';
import Stripe from 'stripe';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { ContextualLogger, LoggerService } from '@core/logger';
import { GatewayOrderCreationException } from '@modules/payments/application/exceptions';
import {
  fromGatewayUnitAmount,
  toGatewayUnitAmount,
} from '@modules/payments/utils/currency-units.utils';

import {
  GatewayCreateOrderParams,
  GatewayOrderResult,
  GatewayOrderStatus,
  GatewayOrderSummary,
  GatewayVerifyParams,
  PaymentGatewayAdapter,
} from '../payment-gateway.interface';

/** Bounded HTTP timeout (ms) for Stripe API requests inside Cloud Run request budgets. */
const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Adapts the official Stripe Node SDK (`stripe`) to `PaymentGatewayAdapter`
 * using Stripe Checkout Sessions in embedded mode (`ui_mode: 'embedded_page'`).
 *
 * All credentials are read from `ConfigService` — never from `process.env` directly.
 * - `STRIPE_PUBLISHABLE_KEY` (`pk_...`) is browser-safe and returned via `action.keyId`.
 * - `STRIPE_SECRET_KEY` (`sk_...` / `rk_...`) and `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
 *   never leave the server.
 */
@Injectable()
export class StripeGateway implements PaymentGatewayAdapter {
  readonly provider = PaymentGateway.STRIPE;

  private readonly logger: ContextualLogger;
  private readonly client: Stripe | null;
  private readonly publishableKey: string;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly appUrl: string;

  constructor(
    private readonly configService: ConfigService,
    logger: LoggerService,
  ) {
    this.logger = logger.forContext(StripeGateway.name);
    this.publishableKey = (
      this.configService.get<string>('STRIPE_PUBLISHABLE_KEY') ?? ''
    ).trim();
    this.secretKey = (
      this.configService.get<string>('STRIPE_SECRET_KEY') ?? ''
    ).trim();
    this.webhookSecret = (
      this.configService.get<string>('STRIPE_WEBHOOK_SECRET') ?? ''
    ).trim();
    this.appUrl = (
      this.configService.get<string>('APP_URL') || 'https://breathaway.app/app'
    ).replace(/\/+$/, '');

    this.client = this.secretKey
      ? new Stripe(this.secretKey, {
          apiVersion: '2026-12-16.endive',
          timeout: STRIPE_REQUEST_TIMEOUT_MS,
        })
      : null;
  }

  /**
   * Creates an Embedded Stripe Checkout Session (`ui_mode: 'embedded_page'`).
   *
   * - Sets `billing_address_collection: 'required'` and a descriptive `payment_intent_data.description`
   *   to satisfy Indian RBI export compliance for international transactions.
   * - Passes `idempotencyKey: params.receipt` so network retries never create duplicate sessions.
   *
   * @throws {GatewayOrderCreationException} When Stripe credentials are missing or the API fails.
   */
  async createOrder(
    params: GatewayCreateOrderParams,
  ): Promise<GatewayOrderResult> {
    if (!this.client || !this.publishableKey) {
      this.logger.warn('Stripe API credentials are not configured', {
        receipt: params.receipt,
        step: 'stripe_create_session',
      });
      throw new GatewayOrderCreationException(
        'STRIPE',
        'Stripe API credentials are not configured',
      );
    }

    const unitAmount = this.toStripeUnitAmount(params.amount, params.currency);
    const productName = params.planName || 'BreathAway Credits';
    const description =
      params.planDescription || `${productName} (${params.receipt})`;
    const metadata: Record<string, string> = {
      receipt: params.receipt,
      ...(params.userId ? { userId: params.userId } : {}),
    };

    try {
      const session = await this.client.checkout.sessions.create(
        {
          ui_mode: 'embedded_page',
          mode: 'payment',
          client_reference_id: params.receipt,
          billing_address_collection: 'required',
          customer_email: params.userEmail || undefined,
          line_items: [
            {
              price_data: {
                currency: params.currency.toLowerCase(),
                product_data: {
                  name: productName,
                  ...(params.planDescription
                    ? { description: params.planDescription }
                    : {}),
                },
                unit_amount: unitAmount,
              },
              quantity: 1,
            },
          ],
          metadata,
          payment_intent_data: {
            description,
            metadata,
          },
          return_url: `${this.appUrl}/pay/return?gateway=stripe&session_id={CHECKOUT_SESSION_ID}`,
        },
        {
          idempotencyKey: params.receipt,
        },
      );

      this.logger.debug('Stripe Checkout Session created', {
        receipt: params.receipt,
        sessionId: session.id,
        stripeRequestId: session.lastResponse?.requestId,
        step: 'stripe_create_session',
      });

      return {
        gatewayOrderId: session.id,
        gatewayCreatedAt: DateUtil.parse(session.created * 1000),
        action: {
          type: 'sdk',
          keyId: this.publishableKey,
          gatewayOrderId: session.id,
          clientSecret: session.client_secret ?? undefined,
          prefill: {
            contact: params.userContact,
            name: params.userName,
          },
        },
      };
    } catch (error: unknown) {
      const stripeMeta = this.extractStripeErrorMeta(error);
      this.logger.error('Stripe Checkout Session creation failed', {
        receipt: params.receipt,
        ...stripeMeta,
        step: 'stripe_create_session',
        err: serializeError(error),
      });
      throw new GatewayOrderCreationException(
        'STRIPE',
        this.toClientSafeErrorMessage(error),
      );
    }
  }

  /**
   * Fetches both the normalized order status and captured PaymentIntent ID (`pi_...`)
   * in a single Stripe API call.
   */
  async fetchOrderSummary(
    gatewayOrderId: string,
  ): Promise<GatewayOrderSummary> {
    if (!this.client) {
      return { status: GatewayOrderStatus.PENDING, capturedPaymentId: null };
    }

    try {
      const session =
        await this.client.checkout.sessions.retrieve(gatewayOrderId);

      this.logger.debug('Stripe Checkout Session retrieved', {
        sessionId: gatewayOrderId,
        paymentStatus: session.payment_status,
        status: session.status,
        stripeRequestId: session.lastResponse?.requestId,
        step: 'stripe_retrieve_session',
      });

      if (session.payment_status === 'paid') {
        const capturedPaymentId = session.payment_intent
          ? typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent.id
          : null;

        return {
          status: GatewayOrderStatus.CAPTURED,
          capturedPaymentId,
        };
      }

      if (session.status === 'expired') {
        return {
          status: GatewayOrderStatus.CANCELLED,
          capturedPaymentId: null,
        };
      }

      return { status: GatewayOrderStatus.PENDING, capturedPaymentId: null };
    } catch (error: unknown) {
      const stripeMeta = this.extractStripeErrorMeta(error);
      this.logger.warn('Stripe Checkout Session retrieval failed', {
        sessionId: gatewayOrderId,
        ...stripeMeta,
        step: 'stripe_retrieve_session',
        err: serializeError(error),
      });
      return { status: GatewayOrderStatus.PENDING, capturedPaymentId: null };
    }
  }

  /**
   * Polls Stripe for the current status of a Checkout Session.
   *
   * Used by client-side `verifyPayment` and the reconciliation cron for stale PENDING orders.
   */
  async fetchOrderStatus(gatewayOrderId: string): Promise<GatewayOrderStatus> {
    const summary = await this.fetchOrderSummary(gatewayOrderId);
    return summary.status;
  }

  /**
   * Fetches the underlying PaymentIntent ID (`pi_...`) for a paid Checkout Session.
   * Ensures webhook fulfillment, client verification, and reconciliation share the
   * exact same `Transaction.gatewayTransactionId`.
   */
  async fetchCapturedPaymentId(gatewayOrderId: string): Promise<string | null> {
    const summary = await this.fetchOrderSummary(gatewayOrderId);
    return summary.capturedPaymentId;
  }

  /**
   * Stripe Checkout does not use client-side HMAC signatures.
   * Client-side verification polls the Stripe Checkout Session directly via `fetchOrderSummary`.
   */
  verifySignature(_params: GatewayVerifyParams): boolean {
    return false;
  }

  /**
   * Verifies a Stripe webhook signature against the raw body bytes and constructs
   * the typed `Stripe.Event`. Enforces Stripe's default 300-second replay window.
   *
   * Uses `Stripe.webhooks.constructEvent` directly so webhook verification works
   * independently of `STRIPE_SECRET_KEY`.
   *
   * @throws {InternalServerErrorException} When `STRIPE_WEBHOOK_SECRET` is not configured.
   * @throws {Stripe.errors.StripeSignatureVerificationError} When the signature is invalid.
   */
  constructWebhookEvent(
    rawBody: Buffer | string,
    signatureHeader: string,
  ): Stripe.Event {
    if (!this.webhookSecret) {
      throw new InternalServerErrorException(
        'STRIPE_WEBHOOK_SECRET configuration is empty',
      );
    }

    return Stripe.webhooks.constructEvent(
      rawBody,
      signatureHeader,
      this.webhookSecret,
    );
  }

  /**
   * Resolves the parent PaymentIntent ID (`pi_...`) for a Stripe Charge (`ch_...`),
   * used when `charge.dispute.*` webhooks omit `payment_intent`.
   */
  async resolvePaymentIntentFromCharge(
    chargeId: string,
  ): Promise<string | null> {
    if (!this.client) {
      return null;
    }

    try {
      const charge = await this.client.charges.retrieve(chargeId);
      if (typeof charge.payment_intent === 'string') {
        return charge.payment_intent;
      }
      return charge.payment_intent?.id ?? null;
    } catch (error) {
      this.logger.warn('Failed to resolve PaymentIntent from Stripe charge', {
        chargeId,
        step: 'stripe_resolve_charge_pi',
        err: serializeError(error),
        ...this.extractStripeErrorMeta(error),
      });
      throw error;
    }
  }

  /**
   * Lists all succeeded refunds for a Stripe charge, used when a
   * `charge.refunded` webhook truncates `charge.refunds.data` (`has_more: true`).
   */
  async listSucceededRefundsForCharge(chargeId: string): Promise<
    Array<{
      id: string;
      amount: number;
      currency?: string;
      reason?: string | null;
      status?: string | null;
      created?: number;
    }>
  > {
    if (!this.client) {
      return [];
    }

    try {
      const refunds: Array<{
        id: string;
        amount: number;
        currency?: string;
        reason?: string | null;
        status?: string | null;
        created?: number;
      }> = [];

      for await (const refund of this.client.refunds.list({
        charge: chargeId,
        limit: 100,
      })) {
        if (refund.status === 'succeeded') {
          refunds.push({
            id: refund.id,
            amount: refund.amount,
            currency: refund.currency,
            reason: refund.reason,
            status: refund.status,
            created: refund.created,
          });
        }
      }

      return refunds;
    } catch (error) {
      this.logger.error('Failed to list full refunds for Stripe charge', {
        chargeId,
        step: 'stripe_list_charge_refunds',
        err: serializeError(error),
        ...this.extractStripeErrorMeta(error),
      });
      throw error;
    }
  }

  /**
   * Converts a Stripe wire-unit amount back to BreathAway's internal `price * 100`
   * smallest-unit convention (inverse of `toStripeUnitAmount`).
   */
  fromStripeUnitAmount(amount: number, currency?: string): number {
    return fromGatewayUnitAmount(amount, currency, 'smallest');
  }

  private toStripeUnitAmount(amount: number, currency: string): number {
    return toGatewayUnitAmount(amount, currency, 'smallest');
  }

  /**
   * Extracts structured diagnostic metadata from typed Stripe SDK errors,
   * preserving `requestId`, `type`, `code`, and `statusCode` for Cloud Logging.
   */
  private extractStripeErrorMeta(error: unknown): Record<string, unknown> {
    if (!(error instanceof Stripe.errors.StripeError)) {
      return {};
    }
    return {
      stripeErrorType: error.type,
      ...(error.code ? { stripeErrorCode: error.code } : {}),
      ...(error.statusCode !== undefined
        ? { stripeStatusCode: error.statusCode }
        : {}),
      ...(error.requestId ? { stripeRequestId: error.requestId } : {}),
    };
  }

  /**
   * Maps Stripe SDK error types to sanitized client-facing error messages so
   * internal upstream details are logged server-side without leaking in HTTP 502 responses.
   */
  private toClientSafeErrorMessage(error: unknown): string {
    if (error instanceof Stripe.errors.StripeCardError) {
      return error.message || 'Payment card was declined';
    }
    if (error instanceof Stripe.errors.StripeError) {
      switch (error.type) {
        case 'StripeRateLimitError':
        case 'StripeConnectionError':
        case 'StripeAPIError':
          return 'Temporary payment provider error. Please try again.';
        default:
          return 'Unable to initialize Stripe checkout session';
      }
    }
    return 'Unable to initialize Stripe checkout session';
  }
}
