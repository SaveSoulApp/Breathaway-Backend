import { Injectable } from '@nestjs/common';
import { LazyModuleLoader } from '@nestjs/core';

import {
  createLazyServiceAccessor,
  type LazyLoaderLogger,
  unwrapModuleExports,
} from '@common/utils/lazy-module.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PubSubListener } from '@modules/pubsub/pubsub.decorator';

import type { DsarExportWorkerService } from './dsar-export-worker.service';

async function loadDsarWorkerExports(
  logger?: LazyLoaderLogger,
): Promise<typeof import('../dsar-export-worker.module')> {
  if (process.env.JEST_WORKER_ID) {
    return (
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../dsar-export-worker.module') as typeof import('../dsar-export-worker.module')
    );
  }
  return unwrapModuleExports(
    await import('../dsar-export-worker.module.js'),
    'DsarExportWorkerModule',
    logger,
  );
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
  private readonly getDsarWorkerService: () => Promise<DsarExportWorkerService>;

  constructor(logger: LoggerService, lazyModuleLoader: LazyModuleLoader) {
    super(logger);
    const getLazyService = createLazyServiceAccessor(
      lazyModuleLoader,
      () => loadDsarWorkerExports(this.logger),
      (mod) => mod.DsarExportWorkerModule,
      { logger: this.logger, contextName: 'DsarExportWorkerModule' },
    );
    this.getDsarWorkerService = () =>
      getLazyService((m) => m.DsarExportWorkerService);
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

    const worker = await this.getDsarWorkerService();
    await worker.handleDsarExportRequested(data, messageId);
  }
}
