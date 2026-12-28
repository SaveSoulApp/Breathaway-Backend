import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  ApiPaginatedResponse,
  ApiStandardErrors,
  RequireAdminTotp,
} from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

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
}
