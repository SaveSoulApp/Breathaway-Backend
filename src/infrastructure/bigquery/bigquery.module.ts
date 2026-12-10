import { Global, Module } from '@nestjs/common';

import { BigQueryAuditService } from './bigquery-audit.service';

/**
 * Global infrastructure module providing BigQuery audit-trail query capabilities
 * for compliance and DSAR data portability exports.
 *
 * Exports:
 *   - BigQueryAuditService: Partition-pruned, fault-tolerant reader for `audit_logs_dataset.events`.
 */
@Global()
@Module({
  providers: [BigQueryAuditService],
  exports: [BigQueryAuditService],
})
export class BigQueryModule {}
