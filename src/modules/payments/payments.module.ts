import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { IpGeolocationModule } from '@infrastructure/ip-geolocation';
import { AuthModule } from '@modules/auth/auth.module';
import { BlocksModule } from '@modules/blocks/blocks.module';
import { CreditsModule } from '@modules/credits/credits.module';
import { IdentitiesModule } from '@modules/identities/identities.module';
import { TransactionsModule } from '@modules/transactions/transactions.module';

import { CashfreeGateway } from './gateways/cashfree/cashfree.gateway';
import { RazorpayGateway } from './gateways/razorpay/razorpay.gateway';
import { StripeGateway } from './gateways/stripe/stripe.gateway';
import { PaymentLifecycleService } from './payment-lifecycle.service';
import { PaymentRoutesService } from './payment-routes.service';
import { PaymentsController } from './payments.controller';
import { PaymentsReconciliationService } from './payments.reconciliation';
import { PaymentsService } from './payments.service';

/**
 * Encapsulates the web payment bounded context — order creation, gateway routing,
 * administrative route management, client-side verification, and reconciliation.
 *
 * ## Imports
 * - `CreditsModule`: `CreditsService` is used inside the atomic fulfillment
 *   `$transaction` to grant credits on a successful payment.
 * - `TransactionsModule`: `TransactionsService` records the gateway-side event
 *   as a `Transaction` row, providing the idempotency key.
 * - `IpGeolocationModule`: country code fallback for users without a phone-derived
 *   `countryCode` on their `User` row.
 * - `IdentitiesModule`: `IdentitiesService` resolves and decrypts the user's verified
 *   phone number for gateway checkout prefill.
 * - `IdentityCryptoModule`: decrypts user profile firstName for checkout prefill.
 *
 * ## Exports
 * - `PaymentsService`: exported so `WebhooksModule` can call `fulfil()` from the
 *   Razorpay/Cashfree webhook handlers without duplicating the fulfillment logic.
 * - `PaymentRoutesService`: exported for administrative operations (`AdminModule`) and tests.
 * - `PaymentsReconciliationService`: exported for `MaintenanceModule` Cloud Scheduler jobs.
 * - `CashfreeGateway`, `RazorpayGateway` & `StripeGateway`: exported for gateway verification and webhook/admin consumers.
 */
@Module({
  imports: [
    AuthModule,
    BlocksModule,
    CreditsModule,
    TransactionsModule,
    IpGeolocationModule,
    IdentitiesModule,
    IdentityCryptoModule,
  ],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    PaymentLifecycleService,
    PaymentsReconciliationService,
    PaymentRoutesService,
    RazorpayGateway,
    CashfreeGateway,
    StripeGateway,
  ],
  exports: [
    PaymentsService,
    PaymentLifecycleService,
    PaymentRoutesService,
    PaymentsReconciliationService,
    CashfreeGateway,
    RazorpayGateway,
    StripeGateway,
  ],
})
export class PaymentsModule {}
