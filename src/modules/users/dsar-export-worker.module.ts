import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { BigQueryModule } from '@infrastructure/bigquery/bigquery.module';
import { PrismaModule } from '@infrastructure/database/prisma.module';
import { GcpStorageModule } from '@infrastructure/storage/gcp-storage.module';
import { ChatsModule } from '@modules/chats/chats.module';

import { DsarExportWorkerService } from './services/dsar-export-worker.service';

/**
 * Headless worker module encapsulating DSAR data portability archive generation.
 *
 * Loaded lazily via `LazyModuleLoader` only when a `dsar.export.requested`
 * Pub/Sub event is received, deferring `BigQueryModule`, `ChatsModule` worker wiring,
 * and ZIP archive dependencies from container startup.
 */
@Module({
  imports: [
    PrismaModule,
    ChatsModule,
    IdentityCryptoModule,
    GcpStorageModule,
    BigQueryModule,
  ],
  providers: [DsarExportWorkerService],
  exports: [DsarExportWorkerService],
})
export class DsarExportWorkerModule {}

export { DsarExportWorkerService };
