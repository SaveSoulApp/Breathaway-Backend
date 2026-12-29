import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle, seconds } from '@nestjs/throttler';

import { SkipAllThrottles } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import {
  CashfreeWebhookRequestDto,
  MetaWebhookDto,
  RazorpayWebhookRequestDto,
  RevenueCatWebhookRequestDto,
  StripeWebhookRequestDto,
} from './dto';
import {
  CashfreeWebhookGuard,
  MetaWebhookGuard,
  RazorpayWebhookGuard,
  RevenueCatWebhookGuard,
  StripeWebhookGuard,
} from './guards';
import { CashfreePaymentHandler } from './handlers/cashfree-payment.handler';
import { RazorpayPaymentHandler } from './handlers/razorpay-payment.handler';
import { StripePaymentHandler } from './handlers/stripe-payment.handler';
import { WebhooksService } from './webhooks.service';

/**
 * Handles unauthenticated provider webhook callbacks from Meta (Instagram/WhatsApp),
 * Razorpay, Cashfree, Stripe, and RevenueCat, delegating cryptographic verification to per-route guards
 * and skipping JWT/client-identity/throttling guards.
 */
@ApiTags('Webhooks')
@Controller({
  path: 'webhooks',
  version: ['1'],
})
@SkipClientIdentity()
export class WebhooksController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly webhookService: WebhooksService,
    private readonly razorpayPaymentHandler: RazorpayPaymentHandler,
    private readonly cashfreePaymentHandler: CashfreePaymentHandler,
    private readonly stripePaymentHandler: StripePaymentHandler,
  ) {
    super(logger);
  }

  @Get('meta')
  @Throttle({
    short: { limit: 5, ttl: seconds(1) },
    medium: { limit: 15, ttl: seconds(10) },
    long: { limit: 30, ttl: seconds(60) },
  })
  @ApiOperation({ summary: 'Verify Meta Webhook' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Webhook successfully verified',
  })
  @ApiResponse({
    status: HttpStatus.FORBIDDEN,
    description: 'Webhook verification failed: invalid mode or verify token',
  })
  @ApiResponse({
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    description: 'Meta verify token is not configured on the server',
  })
  verifyWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ): string {
    return this.webhookService.verifyMetaWebhook(mode, token, challenge);
  }

  /**
   * Receives Meta (Instagram / WhatsApp) messaging and webhook notifications.
   *
   * Authenticates incoming requests via `MetaWebhookGuard` using HMAC-SHA256
   * signature verification (`X-Hub-Signature-256`) computed over the raw payload
   * with the Meta App Secret (`META_APP_SECRET`).
   *
   * Validates payload against `MetaWebhookDto`. Annotated with `@AllowNonWhitelisted()`
   * because Meta's webhook schemas include echo messages, attachments, read receipts,
   * delivery receipts, and evolving fields that should not cause 400 Bad Request.
   */
  @Post('meta')
  @SkipAllThrottles()
  @UseGuards(MetaWebhookGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Handle Meta Webhook events' })
  @ApiHeader({
    name: 'X-Hub-Signature-256',
    description: 'Meta HMAC-SHA256 signature (format: sha256=<hex_digest>).',
    required: true,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Events successfully received',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Missing or invalid Meta webhook signature.',
  })
  async handleMetaWebhook(@Body() body: MetaWebhookDto) {
    this.logger.debug('Meta webhook received', { object: body.object });

    const results = this.webhookService.parseMetaWebhook(body);
    await this.webhookService.handleMetaWebhookEvents(results);

    return 'EVENT_RECEIVED';
  }

  /**
   * Receives RevenueCat purchase notifications and grants the corresponding credits.
   *
   * Authenticates incoming requests via `RevenueCatWebhookGuard` using HMAC-SHA256
   * signature verification (`X-RevenueCat-Webhook-Signature`).
   *
   * Validates payload against `RevenueCatWebhookRequestDto`. Because third-party webhooks
   * evolve over time (e.g. `discount_*` fields on real purchases), the DTO is annotated
   * with `@AllowNonWhitelisted()`, which signals `AppValidationPipe` to accept newly added
   * properties without throwing `400 Bad Request`.
   *
   * Every outcome the system cannot act on (an unmapped product, an unresolvable
   * customer, a redelivered event) still answers 200: retrying those would never
   * succeed. Genuine faults propagate so the delivery is retried.
   */
  @Post('revenuecat')
  @SkipAllThrottles()
  @UseGuards(RevenueCatWebhookGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Handle RevenueCat purchase webhook events' })
  @ApiHeader({
    name: 'X-RevenueCat-Webhook-Signature',
    description:
      'RevenueCat HMAC-SHA256 delivery signature (format: t=<unix_timestamp>,v1=<hmac_hex>)',
    required: true,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Event received and processed',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Missing or invalid RevenueCat webhook signature',
  })
  async handleRevenueCatWebhook(
    @Body() dto: RevenueCatWebhookRequestDto,
  ): Promise<{ status: string }> {
    const event = this.webhookService.parseRevenueCatWebhook(dto);

    this.logger.debug('RevenueCat webhook received', {
      providerEventType: event.providerEventType,
      gatewayTransactionId: event.gatewayTransactionId,
      productId: event.productId,
      environment: event.environment,
    });

    await this.webhookService.handlePurchaseEvent(event);

    return { status: 'ok' };
  }

  /**
   * Receives Razorpay payment notifications and fulfils the corresponding order.
   *
   * Protected by `RazorpayWebhookGuard` which verifies the `X-Razorpay-Signature`
   * HMAC-SHA256 header against the raw body bytes.
   *
   * Idempotent: a redelivered `payment.captured` for an already-PAID order is
   * detected by the `@@unique([gateway, gatewayTransactionId])` constraint on
   * `Transaction` and silently skipped (returns 200).
   *
   * Events this handler does not recognise are acknowledged (200) and ignored —
   * retrying them would never succeed.
   */
  @Post('payments/razorpay')
  @SkipAllThrottles()
  @UseGuards(RazorpayWebhookGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Handle Razorpay payment webhook events',
    description:
      'Signature-verified, unauthenticated endpoint. Fulfils orders on payment.captured. ' +
      'Idempotent — redeliveries of already-processed events return 200 without re-granting.',
  })
  @ApiHeader({
    name: 'X-Razorpay-Signature',
    description: 'Razorpay HMAC-SHA256 webhook signature (hex-encoded).',
    required: true,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Event received and processed.',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Missing or invalid Razorpay webhook signature.',
  })
  async handleRazorpayWebhook(
    @Body() dto: RazorpayWebhookRequestDto,
  ): Promise<{ status: string }> {
    this.logger.debug('Razorpay webhook received', {
      event: dto.event,
      eventId: dto.event_id,
      paymentId: dto.payload?.payment?.entity?.id,
      orderId: dto.payload?.payment?.entity?.order_id,
    });

    if (this.razorpayPaymentHandler.canHandle(dto)) {
      await this.razorpayPaymentHandler.handle(dto);
    }

    return { status: 'ok' };
  }

  /**
   * Receives Cashfree payment notifications and fulfils the corresponding order.
   *
   * Protected by `CashfreeWebhookGuard` which verifies the `x-webhook-signature`
   * Base64 HMAC-SHA256 header against `timestamp + rawBody`.
   *
   * Idempotent: a redelivered `PAYMENT_SUCCESS_WEBHOOK` for an already-PAID order is
   * detected by the `@@unique([gateway, gatewayTransactionId])` constraint on
   * `Transaction` and silently skipped (returns 200).
   *
   * Events this handler does not recognise are acknowledged (200) and ignored.
   */
  @Post('payments/cashfree')
  @SkipAllThrottles()
  @UseGuards(CashfreeWebhookGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Handle Cashfree payment webhook events',
    description:
      'Signature-verified, unauthenticated endpoint. Fulfils orders on PAYMENT_SUCCESS_WEBHOOK. ' +
      'Idempotent — redeliveries of already-processed events return 200 without re-granting.',
  })
  @ApiHeader({
    name: 'x-webhook-signature',
    description: 'Cashfree HMAC-SHA256 webhook signature (base64-encoded).',
    required: true,
  })
  @ApiHeader({
    name: 'x-webhook-timestamp',
    description: 'Cashfree webhook timestamp.',
    required: true,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Event received and processed.',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Missing or invalid Cashfree webhook signature.',
  })
  async handleCashfreeWebhook(
    @Body() dto: CashfreeWebhookRequestDto,
  ): Promise<{ status: string }> {
    const eventType = dto.type ?? dto.event_type;
    this.logger.debug('Cashfree webhook received', {
      event: eventType,
      paymentId: dto.data?.payment?.cf_payment_id,
      orderId: dto.data?.order?.order_id,
    });

    if (this.cashfreePaymentHandler.canHandle(dto)) {
      await this.cashfreePaymentHandler.handle(dto);
    }

    return { status: 'ok' };
  }

  /**
   * Receives Stripe Checkout webhook notifications and fulfils the corresponding order.
   *
   * Protected by `StripeWebhookGuard` which verifies the `stripe-signature`
   * header against the raw request body bytes using `STRIPE_WEBHOOK_SECRET`.
   *
   * Idempotent: a redelivered `checkout.session.completed` for an already-PAID order
   * is detected by the `@@unique([gateway, gatewayTransactionId])` constraint on
   * `Transaction` and silently skipped (returns 200).
   */
  @Post('payments/stripe')
  @SkipAllThrottles()
  @UseGuards(StripeWebhookGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Handle Stripe payment webhook events',
    description:
      'Signature-verified, unauthenticated endpoint. Fulfils orders on checkout.session.completed / async_payment_succeeded. ' +
      'Idempotent — redeliveries of already-processed events return 200 without re-granting.',
  })
  @ApiHeader({
    name: 'stripe-signature',
    description:
      'Stripe HMAC-SHA256 webhook signature (format: t=<timestamp>,v1=<sig>).',
    required: true,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Event received and processed.',
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Missing or invalid Stripe webhook signature.',
  })
  async handleStripeWebhook(
    @Body() dto: StripeWebhookRequestDto,
  ): Promise<{ status: string }> {
    this.logger.debug('Stripe webhook received', {
      event: dto.type,
      eventId: dto.id,
      sessionId: dto.data?.object?.id,
      paymentIntentId: dto.data?.object?.payment_intent,
    });

    if (this.stripePaymentHandler.canHandle(dto)) {
      await this.stripePaymentHandler.handle(dto);
    }

    return { status: 'ok' };
  }
}
