import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { SendNotificationRequestDto, SendNotificationResponseDto } from './dto';
import { NotificationsService } from './notifications.service';

/**
 * Administrative HTTP controller for notification operations.
 *
 * Dedicated to administrative multi-channel dispatch (Push, Email, In-App, WhatsApp).
 * Protected at class level with Google OIDC Bearer Authentication (`AdminOidcAuthGuard`).
 */
@ApiTags('Admin - Notifications')
@SkipClientIdentity()
@ApiStandardErrors()
@Controller({
  path: 'notifications',
  version: ['1'],
})
@UseGuards(AdminOidcAuthGuard)
@ApiBearerAuth('gcp-oidc')
export class NotificationsAdminController extends BaseController {
  constructor(
    loggerService: LoggerService,
    private readonly notificationsService: NotificationsService,
  ) {
    super(loggerService);
  }

  /**
   * Dispatches a multi-channel notification (Push, Email, In-App, WhatsApp) to target users.
   *
   * Queues the request via Google Cloud Pub/Sub for asynchronous processing and delivery.
   */
  @Post('send')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Dispatch multi-channel notifications (Admin)',
    description:
      'Queues multi-channel notifications (Push, Email, In-App, WhatsApp) for specified users via Pub/Sub. Requires Google OIDC Bearer authentication (`AdminOidcAuthGuard`).',
  })
  @ApiResponse({
    status: HttpStatus.ACCEPTED,
    description: 'Notification dispatch requested and queued successfully.',
    type: SendNotificationResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.UNAUTHORIZED,
    description: 'Invalid or missing admin Google OIDC Bearer credentials.',
  })
  async send(
    @Body() dto: SendNotificationRequestDto,
  ): Promise<SendNotificationResponseDto> {
    const resolvedCount = await this.notificationsService.dispatch(dto);
    const userCount =
      resolvedCount ?? dto.userIds?.length ?? dto.phoneNumbers?.length ?? 0;

    return {
      success: true,
      message: `Notification dispatch requested for ${userCount} users`,
      userCount,
    };
  }
}
