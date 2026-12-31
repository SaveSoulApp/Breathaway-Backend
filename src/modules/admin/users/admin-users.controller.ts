import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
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
  UpdateUserModerationStatusRequestDto,
  UserModerationStatusResponseDto,
} from '@modules/user-reports/dto';
import { UserReportsService } from '@modules/user-reports/user-reports.service';

import { AdminUsersService } from './admin-users.service';
import {
  AdminUserListItemResponseDto,
  AdminUsersQueryRequestDto,
  PaginatedAdminUsersResponseDto,
} from './dto';

/**
 * Administrative read surface for user accounts under `/api/v1/admin/users`.
 *
 * Uses `POST /admin/users/search` so sensitive filter inputs (such as phone numbers)
 * stay in the TLS-encrypted request body rather than URL query strings or Cloud Run
 * HTTP access logs. Protected strictly by Google Cloud OIDC Bearer authentication +
 * GCP IAM authorization (`AdminOidcAuthGuard`) and bypassed from mobile client identity
 * checks (`@SkipClientIdentity()`). Excluded from public OpenAPI documentation.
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
export class AdminUsersController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly adminUsersService: AdminUsersService,
    private readonly userReportsService: UserReportsService,
  ) {
    super(logger);
  }

  /**
   * Returns a paginated, filterable list of user accounts across active, deleted,
   * and incomplete states.
   *
   * @param query - Pagination, phone/country/ID/status/date filters, and sort order.
   * @returns Paginated list of user rows with decrypted phone, name, and join date.
   */
  @Post('search')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Search and list users (Admin)',
    description:
      'Returns a paginated list of users across active, deleted, and other lifecycle states with decrypted phone number, name, and join date. Accepts search parameters via POST body to keep phone numbers out of URL access logs. Requires Google Cloud OIDC ID token with authorized GCP IAM project roles (AdminOidcAuthGuard).',
  })
  @ApiPaginatedResponse(
    AdminUserListItemResponseDto,
    'Paginated list of admin user records',
  )
  @SerializeExpose(PaginatedAdminUsersResponseDto)
  async findAll(
    @Body() query: AdminUsersQueryRequestDto,
  ): Promise<PaginatedAdminUsersResponseDto> {
    return this.adminUsersService.findAll(query);
  }

  /**
   * Updates a user account's moderation status (`ACTIVE`, `SUSPENDED`, or `BANNED`).
   *
   * @param userId - ULID of the target user account.
   * @param dto - Target status, optional suspension expiry, and operational reason.
   * @returns Updated moderation status snapshot.
   */
  @Patch(':userId/status')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Update user moderation status (Admin)',
    description:
      'Suspends, permanently bans, or reactivates a user account. Automatically revokes active sessions and Redis JWT cache on suspension or ban.',
  })
  @ApiParam({ name: 'userId', description: 'ULID of the target user account' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: UserModerationStatusResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid moderation status or suspendedUntil timestamp.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Target user not found.',
  })
  @SerializeExpose(UserModerationStatusResponseDto)
  async updateModerationStatus(
    @Param('userId', ParseUlidPipe) userId: string,
    @Body() dto: UpdateUserModerationStatusRequestDto,
    @Req() request: AdminAuthenticatedRequest & AdminStepUpRequest,
    @CurrentAdminEmail() adminEmail?: string,
  ): Promise<UserModerationStatusResponseDto> {
    const adminIdentifier = resolveAdminIdentifier(request, adminEmail);
    return this.userReportsService.updateUserModerationStatus(
      userId,
      dto,
      adminIdentifier,
    );
  }
}
