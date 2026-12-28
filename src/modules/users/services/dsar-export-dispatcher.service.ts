import { Injectable } from '@nestjs/common';
import { LazyModuleLoader } from '@nestjs/core';

import {
  createLazyServiceAccessor,
  unwrapModuleExports,
} from '@common/utils/lazy-module.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PubSubListener } from '@modules/pubsub/pubsub.decorator';

async function loadDsarWorkerExports(): Promise<
  typeof import('../dsar-export-worker.module')
> {
  if (process.env.JEST_WORKER_ID) {
    return (
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../dsar-export-worker.module') as typeof import('../dsar-export-worker.module')
    );
  }
  return unwrapModuleExports(await import('../dsar-export-worker.module.js'));
}

/**
 * Lightweight Pub/Sub listener dispatcher for DSAR archive export jobs.
 *
 * Stays registered at startup so `PubSubRegistryService` discovers
 * `dsar.export.requested` immediately while deferring loading of
 * `DsarExportWorkerModule`, `BigQueryModule`, and `archiver` until an export job arrives.
 */
@Injectable()
export class DsarExportDispatcherService extends BaseService {
  private readonly getLazyService: ReturnType<
    typeof createLazyServiceAccessor<
      typeof import('../dsar-export-worker.module')
    >
  >;

  constructor(logger: LoggerService, lazyModuleLoader: LazyModuleLoader) {
    super(logger);
    this.getLazyService = createLazyServiceAccessor(
      lazyModuleLoader,
      loadDsarWorkerExports,
      (mod) => mod.DsarExportWorkerModule,
    );
  }

  /**
   * Lazily loads `DsarExportWorkerModule` and delegates execution to `DsarExportWorkerService`.
   */
  @PubSubListener(PubSubEvent.DSAR_EXPORT_REQUESTED)
  async handleDsarExportRequested(
    data: {
      exportId: string;
      userId: string;
      encryptedPassphrase?: string;
      passphrase?: string;
    },
    messageId: string,
  ): Promise<void> {
    this.logger.debug('Dispatching DSAR export job to lazy worker', {
      exportId: data.exportId,
      userId: data.userId,
      messageId,
      step: 'lazy_load_dsar_worker',
    });

    const worker = await this.getLazyService((m) => m.DsarExportWorkerService);
    await worker.handleDsarExportRequested(data, messageId);
  }
}
