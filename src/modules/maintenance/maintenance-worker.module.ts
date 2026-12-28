import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { CreditsModule } from '@modules/credits/credits.module';
import { NotificationsModule } from '@modules/notifications/notifications.module';
import { WhatsAppDeliveryRetryService } from '@modules/notifications/whatsapp/whatsapp-delivery-retry.service';
import { PaymentsModule } from '@modules/payments/payments.module';
import { PaymentsReconciliationService } from '@modules/payments/payments.reconciliation';
import { SubscriptionsModule } from '@modules/subscriptions/subscriptions.module';

import { MaintenanceService } from './maintenance.service';

/**
 * Headless worker module housing scheduled maintenance jobs and downstream
 * domain dependencies.
 *
 * Loaded lazily via `LazyModuleLoader` on `/internal/jobs/*` execution so
 * maintenance orchestration does not weigh down public API cold starts.
 */
@Module({
  imports: [
    ConfigModule,
    CreditsModule,
    NotificationsModule,
    PaymentsModule,
    SubscriptionsModule,
  ],
  providers: [MaintenanceService],
  exports: [MaintenanceService, PaymentsModule, NotificationsModule],
})
export class MaintenanceWorkerModule {}

export {
  MaintenanceService,
  PaymentsReconciliationService,
  WhatsAppDeliveryRetryService,
};
