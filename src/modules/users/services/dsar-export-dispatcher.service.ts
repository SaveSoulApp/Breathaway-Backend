import { Injectable } from '@nestjs/common';
import { LazyModuleLoader } from '@nestjs/core';

import {
  createLazyModuleAccessor,
  unwrapModuleExports,
} from '@common/utils/lazy-module.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PubSubListener } from '@modules/pubsub/pubsub.decorator';

import type { DsarExportWorkerService as DsarExportWorkerServiceType } from './dsar-export-worker.service';

/**
 * Lightweight Pub/Sub listener dispatcher for DSAR archive export jobs.
 *
 * Stays registered at startup so `PubSubRegistryService` discovers
 * `dsar.export.requested` immediately while deferring loading of
 * `DsarExportWorkerModule`, `BigQueryModule`, and `archiver` until an export job arrives.
 */
@Injectable()
export class DsarExportDispatcherService extends BaseService {
  private readonly getWorkerModuleRef: ReturnType<
    typeof createLazyModuleAccessor
  >;

  constructor(logger: LoggerService, lazyModuleLoader: LazyModuleLoader) {
    super(logger);
    this.getWorkerModuleRef = createLazyModuleAccessor(
      lazyModuleLoader,
      async () => (await this.loadWorkerModule()).DsarExportWorkerModule,
    );
  }

  private async loadWorkerModule(): Promise<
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
    const [moduleRef, { DsarExportWorkerService }] = await Promise.all([
      this.getWorkerModuleRef(),
      this.loadWorkerModule(),
    ]);
    const worker = moduleRef.get<DsarExportWorkerServiceType>(
      DsarExportWorkerService,
      { strict: false },
    );
    await worker.handleDsarExportRequested(data, messageId);
  }
}
