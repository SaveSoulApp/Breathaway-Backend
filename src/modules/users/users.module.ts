import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { PrismaModule } from '@infrastructure/database/prisma.module';
import { GcpStorageModule } from '@infrastructure/storage/gcp-storage.module';
import { PubSubModule } from '@modules/pubsub/pubsub.module';

import { DsarExportDispatcherService } from './services/dsar-export-dispatcher.service';
import { DsarExportService } from './services/dsar-export.service';
import { UsersController } from './users.controller';

/**
 * Users module encapsulating account-level operations, GDPR compliance, and DSAR data portability.
 *
 * Background DSAR archive generation (`DsarExportWorkerModule`) is lazily loaded via
 * `LazyModuleLoader` inside `DsarExportDispatcherService` when `dsar.export.requested` fires.
 *
 * Imports:
 *   - PrismaModule: persists and queries `DsarExport` and user compliance records.
 *   - PubSubModule: enqueues DSAR ZIP generation jobs.
 *   - IdentityCryptoModule: decrypts passphrases for DSAR exports.
 *   - GcpStorageModule: mints V4 signed download URLs for completed DSAR archives.
 */
@Module({
  imports: [PrismaModule, PubSubModule, IdentityCryptoModule, GcpStorageModule],
  controllers: [UsersController],
  providers: [DsarExportService, DsarExportDispatcherService],
  exports: [DsarExportService],
})
export class UsersModule {}
