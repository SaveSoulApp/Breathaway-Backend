import { Module } from '@nestjs/common';

import { CreditsModule } from '@modules/credits/credits.module';
import { PaymentsModule } from '@modules/payments/payments.module';
import { SubscriptionsModule } from '@modules/subscriptions/subscriptions.module';
import { TransactionsModule } from '@modules/transactions/transactions.module';

import {
  CashfreeWebhookGuard,
  MetaWebhookGuard,
  RazorpayWebhookGuard,
  RevenueCatWebhookGuard,
  StripeWebhookGuard,
} from './guards';
import { GenericMessageHandler } from './handlers/generic-message.handler';
import { OtpVerificationHandler } from './handlers/otp-verification.handler';
import { CashfreePaymentHandler } from './handlers/cashfree-payment.handler';
import { RazorpayPaymentHandler } from './handlers/razorpay-payment.handler';
import { RevenueCatPurchaseHandler } from './handlers/revenuecat-purchase.handler';
import { StripePaymentHandler } from './handlers/stripe-payment.handler';
import {
  WEBHOOK_MESSAGE_HANDLERS,
  WEBHOOK_PURCHASE_HANDLERS,
} from './webhooks.constants';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

/**
 * Inbound webhook surface for every third party that calls us — Meta,
 * RevenueCat (mobile), Razorpay (web), Cashfree (web), and Stripe (web).
 *
 * Imports:
 *   - TransactionsModule: records the gateway-side money event.
 *   - CreditsModule: grants the credits a purchase buys.
 *   - SubscriptionsModule: maps a store product ID to its credit allocation.
 *   - PaymentsModule: provides `PaymentsService.fulfil()` used by payment webhook handlers.
 */
@Module({
  imports: [
    TransactionsModule,
    CreditsModule,
    SubscriptionsModule,
    PaymentsModule,
  ],
  controllers: [WebhooksController],
  providers: [
    WebhooksService,
    RevenueCatWebhookGuard,
    RazorpayWebhookGuard,
    CashfreeWebhookGuard,
    StripeWebhookGuard,
    MetaWebhookGuard,
    OtpVerificationHandler,
    GenericMessageHandler,
    RevenueCatPurchaseHandler,
    RazorpayPaymentHandler,
    CashfreePaymentHandler,
    StripePaymentHandler,
    {
      provide: WEBHOOK_MESSAGE_HANDLERS,
      useFactory: (
        otp: OtpVerificationHandler,
        generic: GenericMessageHandler,
      ) => [otp, generic],
      inject: [OtpVerificationHandler, GenericMessageHandler],
    },
    {
      provide: WEBHOOK_PURCHASE_HANDLERS,
      useFactory: (revenueCat: RevenueCatPurchaseHandler) => [revenueCat],
      inject: [RevenueCatPurchaseHandler],
    },
  ],
})
export class WebhooksModule {}
