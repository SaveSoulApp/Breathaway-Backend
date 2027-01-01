import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { AuthModule } from '@modules/auth/auth.module';
import { CreditsModule } from '@modules/credits/credits.module';
import { PaymentRoutesAdminController } from '@modules/payments/payment-routes-admin.controller';
import { PaymentsAdminController } from '@modules/payments/payments-admin.controller';
import { PaymentsModule } from '@modules/payments/payments.module';
import { SubscriptionsModule } from '@modules/subscriptions/subscriptions.module';
import { UserReportsAdminController } from '@modules/user-reports/user-reports-admin.controller';
import { UserReportsModule } from '@modules/user-reports/user-reports.module';

import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { StatusModule } from './status/status.module';
import { SubscriptionsAdminController } from './subscriptions/subscriptions-admin.controller';
import { UserTimelineModule } from './user-timeline/user-timeline.module';
import { AdminUsersController } from './users/admin-users.controller';
import { AdminUsersService } from './users/admin-users.service';

/**
 * Encapsulates privileged internal administrative operations across users, credits,
 * subscription plan catalog management, payment gateway routing, and service status verification.
 *
 * Imports:
 *   - IdentityCryptoModule: provides IdentityCryptoService for admin user listing decryption/hashing.
 *   - AuthModule: provides AuthService for non-production developer login (`dev-login`).
 *   - CreditsModule: provides CreditsService for manual credit grants and debits.
 *   - PaymentsModule: provides payment routing services consumed by `PaymentRoutesAdminController`.
 *   - SubscriptionsModule: provides plan/pricing services consumed by `SubscriptionsAdminController`.
 *   - StatusModule: exposes `/admin/status/*` service verification endpoints.
 */
@Module({
  imports: [
    IdentityCryptoModule,
    AuthModule,
    CreditsModule,
    PaymentsModule,
    SubscriptionsModule,
    StatusModule,
    UserReportsModule,
    UserTimelineModule,
  ],
  controllers: [
    AdminController,
    AdminUsersController,
    SubscriptionsAdminController,
    PaymentRoutesAdminController,
    PaymentsAdminController,
    UserReportsAdminController,
  ],
  providers: [AdminService, AdminUsersService],
})
export class AdminModule {}
