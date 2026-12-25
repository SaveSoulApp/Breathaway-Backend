import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { AuthModule } from '@modules/auth/auth.module';

import { ProfilesController } from './profiles.controller';
import { ProfilesService } from './profiles.service';

/**
 * Encapsulates the user profile bounded context — creating, reading, updating,
 * and soft-deleting a user's profile and associated account data (identities,
 * auth credentials, sessions, interactions, and devices).
 *
 * Imports:
 *   - IdentityCryptoModule: Provides envelope encryption and decryption for sensitive PII (firstName, lastName).
 *   - AuthModule: Provides `JwtAuthCacheService` for synchronous Redis JWT cache eviction during `deleteProfile`.
 *
 * Exports:
 *   - None: `ProfilesService` is not consumed by any other module; profile
 *     data access is always routed through this module's HTTP layer.
 */
@Module({
  imports: [IdentityCryptoModule, AuthModule],
  controllers: [ProfilesController],
  providers: [ProfilesService],
})
export class ProfilesModule {}
