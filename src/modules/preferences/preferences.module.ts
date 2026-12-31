import { Module } from '@nestjs/common';

import { PreferencesUnsubscribeController } from './preferences-unsubscribe.controller';
import { PreferencesController } from './preferences.controller';
import { PreferencesService } from './preferences.service';
import { UnsubscribeTokenService } from './unsubscribe-token.service';

/**
 * Encapsulates the notification preferences bounded context, allowing users to
 * independently toggle push, WhatsApp, SMS, and email notification channels or
 * opt out via signed one-click email unsubscribe links.
 *
 * Imports: none — operates solely on shared global infrastructure (`PrismaService`, `ConfigService`).
 * Exports: `PreferencesService` and `UnsubscribeTokenService` for notification dispatchers.
 */
@Module({
  controllers: [PreferencesController, PreferencesUnsubscribeController],
  providers: [PreferencesService, UnsubscribeTokenService],
  exports: [PreferencesService, UnsubscribeTokenService],
})
export class PreferencesModule {}
