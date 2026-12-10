import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { BlocksModule } from '@modules/blocks/blocks.module';

import { MatchesController } from './matches.controller';
import { MatchesService } from './matches.service';

/**
 * Encapsulates the matches bounded context — listing active matches, retrieving
 * match details, and allowing users to unmatch from one another.
 *
 * Imports:
 *   - BlocksModule: imported for domain cohesion around match safety/blocking boundaries.
 *   - IdentityCryptoModule: decrypts target identity public values for match label fallback.
 *
 * Exports:
 *   - MatchesService: shared with MatchResolverModule so the resolver can call
 *     `isIntentCompatible` without duplicating the intent-matching logic.
 */
@Module({
  imports: [BlocksModule, IdentityCryptoModule],
  controllers: [MatchesController],
  providers: [MatchesService],
  exports: [MatchesService],
})
export class MatchesModule {}
