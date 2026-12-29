import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentGateway } from '@prisma/client';
import Stripe from 'stripe';

import { DateUtil } from '@common/utils/date.utils';
import { GatewayOrderCreationException } from '@modules/payments/application/exceptions';

import {
  GatewayCreateOrderParams,
  GatewayOrderResult,
  GatewayOrderStatus,
  GatewayOrderSummary,
  GatewayVerifyParams,
  PaymentGatewayAdapter,
} from '../payment-gateway.interface';

/**
 * Currencies that Stripe treats as zero-decimal (e.g. ¥500 is passed as 500, not 50000).
 * Breathaway's internal pricing utility multiplies all prices by 100, so these currencies
 * must be scaled back to whole units before sending `unit_amount` to Stripe.
 *
 * Note: `UGX` and `ISK` are excluded because Stripe requires two-decimal representation
 * ending in `00` for backward compatibility.
 */
const STRIPE_ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

/**
 * Currencies that Stripe represents in thousandths of a unit (trailing `0`).
 * Since `computePromotionalPricing` multiplies prices by 100, these require `* 10`.
 */
const STRIPE_THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'JOD',
  'KWD',
  'OMR',
  'TND',
]);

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

  private readonly client: Stripe | null;
  private readonly publishableKey: string;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly appUrl: string;

  constructor(private readonly configService: ConfigService) {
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
      const message = error instanceof Error ? error.message : String(error);
      throw new GatewayOrderCreationException('STRIPE', message);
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
    } catch {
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

  private toStripeUnitAmount(amount: number, currency: string): number {
    const code = currency.toUpperCase();
    if (STRIPE_ZERO_DECIMAL_CURRENCIES.has(code)) {
      return Math.round(amount / 100);
    }
    if (STRIPE_THREE_DECIMAL_CURRENCIES.has(code)) {
      return Math.round(amount) * 10;
    }
    return amount;
  }
}
