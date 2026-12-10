import { Module } from '@nestjs/common';

import { AuthModule } from '@modules/auth/auth.module';
import { CreditsModule } from '@modules/credits/credits.module';
import { PaymentRoutesAdminController } from '@modules/payments/payment-routes-admin.controller';
import { PaymentsModule } from '@modules/payments/payments.module';
import { SubscriptionsModule } from '@modules/subscriptions/subscriptions.module';

import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { SubscriptionsAdminController } from './subscriptions/subscriptions-admin.controller';

/**
 * Encapsulates privileged internal administrative operations across users, credits,
 * subscription plan catalog management, and payment gateway routing.
 *
 * Imports:
 *   - AuthModule: provides AuthService for non-production developer login (`dev-login`).
 *   - CreditsModule: provides CreditsService for manual credit grants and debits.
 *   - PaymentsModule: provides payment routing services consumed by `PaymentRoutesAdminController`.
 *   - SubscriptionsModule: provides plan/pricing services consumed by `SubscriptionsAdminController`.
 */
@Module({
  imports: [AuthModule, CreditsModule, PaymentsModule, SubscriptionsModule],
  controllers: [
    AdminController,
    SubscriptionsAdminController,
    PaymentRoutesAdminController,
  ],
  providers: [AdminService],
})
export class AdminModule {}
