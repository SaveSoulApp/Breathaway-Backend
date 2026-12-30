import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import {
  ApiPaginatedResponse,
  ApiStandardErrors,
  CurrentAdminEmail,
  RequireAdminTotp,
} from '@common/decorators';
import {
  type AdminAuthenticatedRequest,
  resolveAdminIdentifier,
} from '@common/decorators/current-admin-email.decorator';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { ParseUlidPipe } from '@common/pipes';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';
import type { AdminStepUpRequest } from '@modules/admin/security/admin-totp.service';

import {
  AdminUserReportQueryRequestDto,
  AdminUserReportResponseDto,
  PaginatedAdminUserReportsResponseDto,
  ReviewUserReportRequestDto,
} from './dto';
import { UserReportsService } from './user-reports.service';

/**
 * Administrative moderation controller for reviewing user-submitted abuse reports
 * under `/api/v1/admin/user-reports`.
 */
@ApiTags('Admin - User Reports')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'admin/user-reports',
  version: ['1'],
})
export class UserReportsAdminController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly userReportsService: UserReportsService,
  ) {
    super(logger);
  }

  /**
   * Lists paginated user abuse reports with filtering for admin moderation queues.
   */
  @Get()
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List user abuse reports (Admin)',
    description:
      'Returns paginated user-submitted abuse reports filtered by status, reason, reporter, or reported user.',
  })
  @ApiPaginatedResponse(
    AdminUserReportResponseDto,
    'Paginated list of user reports for moderation review',
  )
  @SerializeExpose(PaginatedAdminUserReportsResponseDto)
  async findAll(
    @Query() query: AdminUserReportQueryRequestDto,
  ): Promise<PaginatedAdminUserReportsResponseDto> {
    return this.userReportsService.findAllForAdmin(query);
  }

  /**
   * Retrieves detailed moderation context for a specific user abuse report.
   */
  @Get(':id')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get user abuse report details (Admin)' })
  @ApiParam({ name: 'id', description: 'ULID of the user report' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminUserReportResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User report not found.',
  })
  @SerializeExpose(AdminUserReportResponseDto)
  async findOne(
    @Param('id', ParseUlidPipe) id: string,
  ): Promise<AdminUserReportResponseDto> {
    return this.userReportsService.findOneForAdmin(id);
  }

  /**
   * Triages a user abuse report and optionally suspends or bans the reported user atomically.
   */
  @Patch(':id')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Review and resolve a user abuse report (Admin)',
    description:
      'Updates report triage status/notes and optionally suspends or bans the reported user atomically with session revocation.',
  })
  @ApiParam({ name: 'id', description: 'ULID of the user report' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminUserReportResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid status transition or moderation action.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User report not found.',
  })
  @SerializeExpose(AdminUserReportResponseDto)
  async review(
    @Param('id', ParseUlidPipe) id: string,
    @Body() dto: ReviewUserReportRequestDto,
    @Req() request: AdminAuthenticatedRequest & AdminStepUpRequest,
    @CurrentAdminEmail() adminEmail?: string,
  ): Promise<AdminUserReportResponseDto> {
    const adminIdentifier = resolveAdminIdentifier(request, adminEmail);
    return this.userReportsService.reviewReport(id, dto, adminIdentifier);
  }
}
