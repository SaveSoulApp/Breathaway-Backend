import { Global, Module } from '@nestjs/common';

import { GcpStorageService } from './gcp-storage.service';

/**
 * Global infrastructure module providing Google Cloud Storage operations
 * (file uploads and V4 signed URL generation) across feature and compliance modules.
 *
 * Exports:
 *   - GcpStorageService: Wrapped `@google-cloud/storage` client for DSAR and legal archival flows.
 */
@Global()
@Module({
  providers: [GcpStorageService],
  exports: [GcpStorageService],
})
export class GcpStorageModule {}
