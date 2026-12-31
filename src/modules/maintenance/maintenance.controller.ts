import {
  Controller,
  GoneException,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { LazyModuleLoader } from '@nestjs/core';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, SkipAllThrottles } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { GcpOidcAuthGuard } from '@common/guards';
import {
  createLazyServiceAccessor,
  type LazyLoaderLogger,
  unwrapModuleExports,
} from '@common/utils/lazy-module.utils';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import type { WhatsAppDeliveryRetryService } from '@modules/notifications/whatsapp/whatsapp-delivery-retry.service';
import type { PaymentsReconciliationService } from '@modules/payments/payments.reconciliation';

import { RotateInstagramTokenResponseDto } from './dto';
import type { MaintenanceService } from './maintenance.service';

async function loadMaintenanceWorkerExports(
  logger?: LazyLoaderLogger,
): Promise<typeof import('./maintenance-worker.module')> {
  if (process.env.JEST_WORKER_ID) {
    return (
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./maintenance-worker.module') as typeof import('./maintenance-worker.module')
    );
  }
  return unwrapModuleExports(
    await import('./maintenance-worker.module.js'),
    'MaintenanceWorkerModule',
    logger,
  );
}

@ApiTags('Internal Jobs')
@SkipClientIdentity()
@SkipAllThrottles()
@ApiBearerAuth('gcp-oidc')
@UseGuards(GcpOidcAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'internal/jobs',
  version: ['1'],
})
/**
 * Internal HTTP controller that exposes GCP Cloud Scheduler job endpoints for
 * scheduled data-hygiene operations.
 *
 * All routes are protected by `GcpOidcAuthGuard`, which validates the OIDC
 * token issued by Cloud Scheduler — no user JWT is involved. The
 * `@SkipClientIdentity()` decorator bypasses the standard client-identity
 * middleware, since requests originate from Google infrastructure, not app
 * clients. Internal infrastructure endpoints intended solely for Cloud Scheduler.
 */
export class MaintenanceController extends BaseController {
  private readonly getMaintenanceService: () => Promise<MaintenanceService>;
  private readonly getPaymentsReconciliationService: () => Promise<PaymentsReconciliationService>;
  private readonly getWhatsAppDeliveryRetryService: () => Promise<WhatsAppDeliveryRetryService>;

  constructor(logger: LoggerService, lazyModuleLoader: LazyModuleLoader) {
    super(logger);
    const getLazyService = createLazyServiceAccessor(
      lazyModuleLoader,
      () => loadMaintenanceWorkerExports(this.logger),
      (mod) => mod.MaintenanceWorkerModule,
      { logger: this.logger, contextName: 'MaintenanceWorkerModule' },
    );
    this.getMaintenanceService = () =>
      getLazyService((m) => m.MaintenanceService);
    this.getPaymentsReconciliationService = () =>
      getLazyService((m) => m.PaymentsReconciliationService);
    this.getWhatsAppDeliveryRetryService = () =>
      getLazyService((m) => m.WhatsAppDeliveryRetryService);
  }

  /**
   * Triggers the credit-bundle expiry fan-out: paginates all users with
   * expired CREDIT rows and publishes one `credit.expiry.batch` Pub/Sub
   * message per page. Actual expiration runs asynchronously via push delivery
   * to `CreditsService.handleExpiryBatch`.
   *
   * Intended to be called daily by GCP Cloud Scheduler. Returns a lightweight
   * summary of how many batches were published and how many users were enqueued.
   *
   * @returns `{ batchesPublished, totalUsersEnqueued }`
   */
  @Post('expire-bundles')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Fan-out credit bundle expiry batches to Pub/Sub' })
  @ApiResponse({ status: HttpStatus.OK })
  async expireCreditBundles() {
    const service = await this.getMaintenanceService();
    return service.expireCreditBundles();
  }

  /**
   * Triggers the scheduled subscription expiry sweep, marking active or grace-period
   * subscriptions whose `expiresAt` has passed as `EXPIRED`.
   *
   * @returns Summary of expired subscription records processed in this run.
   */
  @Post('expire-subscriptions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Run job to expire active subscriptions past their expiry date',
  })
  @ApiResponse({ status: HttpStatus.OK })
  async expireSubscriptions() {
    const service = await this.getMaintenanceService();
    return service.expireSubscriptions();
  }

  /**
   * Triggers the 7-day credit-bundle expiry warning fan-out, enqueueing notification
   * batches via Pub/Sub for users with bundles expiring in 7 days.
   *
   * @returns Fan-out summary of batches published and users enqueued.
   */
  @Post('warn-expiring-bundles')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Fan-out warnings for credit bundles expiring in 7 days',
  })
  @ApiResponse({ status: HttpStatus.OK })
  async warnExpiringBundles() {
    const service = await this.getMaintenanceService();
    return service.warnExpiringCreditBundles();
  }

  /**
   * Triggers the payment reconciliation job, which polls all PENDING
   * `PaymentOrder` rows older than 15 minutes against the payment gateway and
   * settles their status (PAID / FAILED / EXPIRED).
   *
   * Intended to be called every 2 minutes by GCP Cloud Scheduler. Running as
   * an HTTP-triggered job ensures exactly one execution per tick, regardless
   * of how many Cloud Run instances are active.
   *
   * @returns A summary `{ total, settled, failed, expired }` of the run.
   */
  @Post('reconcile-payments')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reconcile stale PENDING payment orders against the gateway',
  })
  @ApiResponse({ status: HttpStatus.OK })
  async reconcilePayments() {
    const service = await this.getPaymentsReconciliationService();
    return service.reconcileStaleOrders();
  }

  /**
   * Refreshes the system-level Instagram access token via the Graph API and
   * persists the updated token directly to GCP Secret Manager.
   *
   * @deprecated Disabled because the Instagram System User access token never
   * expires under the unified Facebook/Instagram login experience.
   *
   * @throws {GoneException} Always thrown with HTTP 410 to indicate the endpoint is disabled.
   */
  @Post('rotate-instagram-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    deprecated: true,
    summary: 'Rotate Instagram access token and update GCP Secret Manager',
  })
  @ApiResponse({
    status: HttpStatus.GONE,
    description: 'Instagram token rotation is deprecated and disabled',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Instagram access token refreshed successfully',
    type: RotateInstagramTokenResponseDto,
  })
  rotateInstagramToken(): never {
    this.logger.warn(
      'Attempted to call deprecated rotate-instagram-token endpoint',
      { step: 'deprecated_endpoint_called' },
    );
    throw new GoneException(
      'Instagram token rotation is deprecated and disabled; the system user token no longer expires.',
    );
  }

  /**
   * Purges expired and stale user session records older than the retention threshold (7 days).
   *
   * Intended to be invoked weekly by GCP Cloud Scheduler. Returns HTTP 204 No Content
   * upon successful execution without requiring a request body.
   */
  @Post('purge-expired-sessions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Purge expired user sessions older than the retention threshold',
  })
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'Expired user sessions purged successfully',
  })
  async purgeExpiredSessions(): Promise<void> {
    const service = await this.getMaintenanceService();
    await service.purgeExpiredUserSessions();
  }

  /**
   * Purges read or dismissed notifications older than the retention threshold (90 days).
   *
   * Intended to be invoked weekly by GCP Cloud Scheduler. Returns HTTP 204 No Content.
   */
  @Post('purge-old-notifications')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Purge read or dismissed notifications older than the retention threshold',
  })
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'Old notifications purged successfully',
  })
  async purgeOldNotifications(): Promise<void> {
    const service = await this.getMaintenanceService();
    await service.purgeOldNotifications();
  }

  /**
   * Verifies in-flight WhatsApp message delivery statuses (`AWAITING_STATUS`)
   * and retries eligible marketing-cap / rate-limit failures (`PENDING_RETRY`).
   *
   * Intended to be invoked hourly by GCP Cloud Scheduler.
   */
  @Post('process-whatsapp-deliveries')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Poll in-flight WhatsApp statuses and retry eligible failed deliveries',
  })
  @ApiResponse({ status: HttpStatus.OK })
  async processWhatsAppDeliveries() {
    const service = await this.getWhatsAppDeliveryRetryService();
    return service.processDueDeliveries();
  }
}
