import { Injectable } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { serializeError } from '@common/utils/error.utils';
import { createLazyClientAccessor } from '@common/utils/lazy-module.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';

/**
 * Result wrapper returned by `BigQueryAuditService.queryUserAuditLogsWithStatus`
 * so callers can distinguish an empty result set from an unreachable dataset.
 */
export interface BigQueryAuditQueryResult {
  rows: Array<Record<string, unknown>>;
  status: 'ok' | 'unavailable';
}

/**
 * Optional query filters for fetching a user's audit trail from BigQuery.
 */
export interface BigQueryUserAuditQueryOptions {
  userId: string;
  from?: Date;
  to?: Date;
  actionTypes?: string[];
  limit?: number;
}

/**
 * Service encapsulating BigQuery audit log queries for compliance and DSAR data portability.
 *
 * Designed with defensive error boundaries and partition pruning to ensure queries
 * are fast, low-cost, and never block data subject exports when BigQuery is unprovisioned
 * or temporarily unreachable.
 */
@Injectable()
export class BigQueryAuditService extends BaseService {
  private readonly clientAccessor = createLazyClientAccessor(() => {
    const bigQueryPkg =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('@google-cloud/bigquery') as typeof import('@google-cloud/bigquery');
    return new bigQueryPkg.BigQuery({ projectId: this.projectId });
  });
  private readonly projectId: string;
  private readonly datasetId: string;
  private readonly tableId: string;

  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
  ) {
    super(logger);
    this.projectId =
      this.configService.get<string>('GCP_PROJECT_ID') ??
      'breathaway-development';
    this.datasetId =
      this.configService.get<string>('AUDIT_BIGQUERY_DATASET') ??
      'audit_logs_dataset';
    this.tableId =
      this.configService.get<string>('AUDIT_BIGQUERY_TABLE') ?? 'events';
  }

  /**
   * Queries audit log events for a specific user.
   *
   * Applies partition pruning against publish_time (last 365 days) and parameterizes
   * the userId filter to prevent SQL injection and full table scan billing.
   *
   * If BigQuery is unavailable (e.g. local development or missing dataset), gracefully
   * returns an empty list and logs a warning to prevent failing the overall DSAR pipeline.
   *
   * @param userId - The unique identifier of the data subject.
   * @param limit - Maximum number of audit records to return (defaults to 1000).
   * @returns Array of structured audit event records.
   */
  async queryUserAuditLogs(
    userId: string,
    limit: number = 1000,
  ): Promise<Array<Record<string, unknown>>> {
    const result = await this.queryUserAuditLogsWithStatus({ userId, limit });
    return result.rows;
  }

  /**
   * Queries audit log events for a specific user with explicit date bounds and
   * availability status metadata for admin timeline stitching.
   */
  async queryUserAuditLogsWithStatus(
    options: BigQueryUserAuditQueryOptions,
  ): Promise<BigQueryAuditQueryResult> {
    const { userId, from, to, actionTypes, limit = 1000 } = options;
    const ctx = {
      userId,
      limit,
      from: from?.toISOString(),
      to: to?.toISOString(),
      step: 'query_audit_logs',
    };

    const whereClauses: string[] = [];
    const params: Record<string, unknown> = { userId, limit };

    if (from) {
      whereClauses.push('publish_time >= TIMESTAMP(@fromIso)');
      params.fromIso = from.toISOString();
    } else {
      whereClauses.push(
        'publish_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 365 DAY)',
      );
    }

    if (to) {
      whereClauses.push('publish_time <= TIMESTAMP(@toIso)');
      params.toIso = to.toISOString();
    }

    if (actionTypes && actionTypes.length > 0) {
      whereClauses.push('JSON_VALUE(data.actionType) IN UNNEST(@actionTypes)');
      params.actionTypes = actionTypes;
    }

    whereClauses.push('JSON_VALUE(data.userId) = @userId');

    const query = `
      SELECT
        message_id,
        publish_time,
        data,
        attributes
      FROM \`${this.projectId}.${this.datasetId}.${this.tableId}\`
      WHERE
        ${whereClauses.join('\n        AND ')}
      ORDER BY publish_time DESC
      LIMIT @limit
    `;

    try {
      this.logger.debug('Executing BigQuery audit log query', ctx);

      const [rows] = await this.clientAccessor.get().query({
        query,
        params,
      });

      this.logger.debug('BigQuery audit log query completed', {
        ...ctx,
        recordCount: rows.length,
      });

      return {
        rows: rows as Array<Record<string, unknown>>,
        status: 'ok',
      };
    } catch (err: unknown) {
      this.logger.warn(
        'BigQuery audit log query failed or dataset unreachable; returning empty audit trail',
        {
          step: 'query_audit_logs_fallback',
          userId,
          limit,
          err: serializeError(err),
        },
      );
      return {
        rows: [],
        status: 'unavailable',
      };
    }
  }
}
