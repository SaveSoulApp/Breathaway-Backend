import { Module } from '@nestjs/common';

import { GcpSecretManagerModule } from '@core/gcp-secret-manager/gcp-secret-manager.module';

import { InstagramController } from './instagram.controller';
import { InstagramService } from './instagram.service';

/**
 * Encapsulates Meta/Instagram Graph API integration — refreshing user access tokens
 * and sending direct messages (e.g., Instagram DM OTP verification confirmations).
 *
 * Imports:
 *   - GcpSecretManagerModule: reads `access-token-instagram` (and persists manual refreshes).
 *
 * Exports:
 *   - InstagramService: exposes `sendDirectMessage`, `refreshAccessToken`, and deprecated
 *     `refreshSystemAccessToken` to IdentityWorkflowsModule and MaintenanceModule.
 */
@Module({
  imports: [GcpSecretManagerModule],
  controllers: [InstagramController],
  providers: [InstagramService],
  exports: [InstagramService],
})
export class InstagramModule {}
