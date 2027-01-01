import { Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { BigQueryModule } from '@infrastructure/bigquery/bigquery.module';
import { ChatsModule } from '@modules/chats/chats.module';
import { CreditsModule } from '@modules/credits/credits.module';

import { UserTimelineController } from './user-timeline.controller';
import { UserTimelineService } from './user-timeline.service';

/**
 * Isolated administrative module serving `POST /api/v1/admin/users/:userId/timeline`.
 *
 * Keeps timeline orchestration, multi-store queries, and Source-of-Truth deduplication
 * decoupled from `AdminUsersService`.
 */
@Module({
  imports: [IdentityCryptoModule, BigQueryModule, ChatsModule, CreditsModule],
  controllers: [UserTimelineController],
  providers: [UserTimelineService],
  exports: [UserTimelineService],
})
export class UserTimelineModule {}
