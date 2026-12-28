import { Module } from '@nestjs/common';

import { ReportsController } from './reports.controller';

/**
 * Encapsulates administrative analytics and KPI reporting.
 *
 * `ReportsWorkerModule` (`ReportsService`) is loaded lazily via `LazyModuleLoader`
 * on the first `/admin/reports/*` invocation so the 2,200+ line reporting engine
 * stays out of cold-start initialization.
 */
@Module({
  controllers: [ReportsController],
})
export class ReportsModule {}
