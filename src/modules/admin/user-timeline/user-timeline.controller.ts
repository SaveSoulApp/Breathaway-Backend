import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { ParseUlidPipe } from '@common/pipes';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { UserTimelineQueryRequestDto, UserTimelineResponseDto } from './dto';
import { UserTimelineService } from './user-timeline.service';

/**
 * Administrative endpoint exposing a customer's chronological, hierarchical
 * journey timeline (`POST /api/v1/admin/users/:userId/timeline`) for dispute
 * investigation and support resolution.
 */
@ApiTags('Admin - Users')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'admin/users',
  version: ['1'],
})
export class UserTimelineController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly userTimelineService: UserTimelineService,
  ) {
    super(logger);
  }

  /**
   * Returns a paginated, filterable, searchable hierarchical timeline of all
   * actions and system/counterpart events associated with a user account.
   */
  @Post(':userId/timeline')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get customer journey timeline (Admin)',
    description:
      'Stitches chronological and hierarchical user, counterpart, system, and admin events across PostgreSQL, Supabase chat metadata, and BigQuery audit logs with deterministic deduplication.',
  })
  @ApiParam({ name: 'userId', description: 'ULID of the target user account' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Customer journey timeline retrieved successfully.',
    type: UserTimelineResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Target user not found.',
  })
  @SerializeExpose(UserTimelineResponseDto)
  async getUserTimeline(
    @Param('userId', ParseUlidPipe) userId: string,
    @Body() query: UserTimelineQueryRequestDto,
  ): Promise<UserTimelineResponseDto> {
    return this.userTimelineService.getUserTimeline(userId, query);
  }
}
