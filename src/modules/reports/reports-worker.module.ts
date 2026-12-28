import { Module } from '@nestjs/common';

import { ReportsService } from './reports.service';

/**
 * Headless worker module housing the administrative reporting aggregation engine.
 *
 * Loaded lazily via `LazyModuleLoader` on the first `/admin/reports/*` request so
 * `ReportsService` is not instantiated during normal user-facing cold starts.
 */
@Module({
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsWorkerModule {}

export { ReportsService };
