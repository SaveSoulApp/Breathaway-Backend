import { Module } from '@nestjs/common';

import { NotificationsModule } from '@modules/notifications/notifications.module';

import { StatusController } from './status.controller';
import { StatusService } from './status.service';

/**
 * Encapsulates administrative service verification APIs (`/api/v1/admin/status/*`)
 * for validating WhatsApp and Email templates and credentials end-to-end.
 */
@Module({
  imports: [NotificationsModule],
  controllers: [StatusController],
  providers: [StatusService],
  exports: [StatusService],
})
export class StatusModule {}
