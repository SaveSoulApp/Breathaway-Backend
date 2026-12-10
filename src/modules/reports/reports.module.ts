import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * Encapsulates administrative analytics and KPI reporting backed by PostgreSQL
 * aggregations over users, engagement, financial orders/subscriptions, and time-series trends.
 */
@Module({
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
