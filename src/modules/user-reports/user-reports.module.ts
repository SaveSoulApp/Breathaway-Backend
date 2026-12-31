import { Module } from '@nestjs/common';

import { AuthModule } from '@modules/auth/auth.module';

import { UserReportsController } from './user-reports.controller';
import { UserReportsService } from './user-reports.service';

/**
 * Encapsulates user-submitted abuse reporting and account moderation workflows.
 *
 * Imports `AuthModule` to immediately evict active Redis JWT caches when an
 * administrative moderation action suspends or bans a reported account.
 */
@Module({
  imports: [AuthModule],
  controllers: [UserReportsController],
  providers: [UserReportsService],
  exports: [UserReportsService],
})
export class UserReportsModule {}
