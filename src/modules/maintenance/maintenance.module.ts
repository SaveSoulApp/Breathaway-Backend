import { Module } from '@nestjs/common';

import { MaintenanceController } from './maintenance.controller';

/**
 * Encapsulates scheduled maintenance HTTP endpoints triggered by GCP Cloud Scheduler
 * under `/internal/jobs/*`.
 *
 * `MaintenanceWorkerModule` (`MaintenanceService` and its domain dependencies) is loaded
 * lazily via `LazyModuleLoader` on first job invocation to keep container startup lean.
 */
@Module({
  controllers: [MaintenanceController],
})
export class MaintenanceModule {}
