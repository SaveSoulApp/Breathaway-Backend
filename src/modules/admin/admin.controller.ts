import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import {
  ApiStandardErrors,
  ClientIp,
  DeviceId,
  NonProductionOnly,
  RequireAdminTotp,
  UserAgent,
} from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { RequireTimezoneGuard } from '@common/guards';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AuthService } from '@modules/auth/auth.service';
import { AUTH_DEV_LOGIN_THROTTLE } from '@modules/auth/constants';
import { DevLoginRequestDto, UserAuthResponseDto } from '@modules/auth/dto';
import { CreditsService } from '@modules/credits/credits.service';
import {
  ConsumeCreditsRequestDto,
  CreditLedgerResponseDto,
  GrantCreditsRequestDto,
} from '@modules/credits/dto';

import { AdminService } from './admin.service';
import {
  DeleteAccountRequestDto,
  TruncateDatabaseRequestDto,
  TruncateDatabaseResponseDto,
} from './dto';
import { AdminOidcAuthGuard } from './guards/admin-oidc-auth.guard';

/**
 * Handles privileged administrative HTTP operations under `/api/v1/admin`.
 *
 * All routes bypass mobile client headers via `@SkipClientIdentity()` and require
 * Google Cloud OIDC Bearer authentication + GCP IAM authorization via `AdminOidcAuthGuard`.
 * Non-production utilities (`dev-login`, `database/truncate`) are additionally gated by
 * `@NonProductionOnly()`.
 */
@ApiTags('Admin')
@SkipClientIdentity()
@ApiStandardErrors()
@Controller({
  path: 'admin',
  version: ['1'],
})
@UseGuards(AdminOidcAuthGuard)
@ApiBearerAuth('gcp-oidc')
export class AdminController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly adminService: AdminService,
    private readonly creditsService: CreditsService,
    private readonly authService: AuthService,
  ) {
    super(logger);
  }

  /**
   * Soft-deletes a user account and cascades teardown across social, auth, and session state.
   *
   * @param userId - ULID of the target user account to soft-delete.
   * @param dto - Operational reason recorded in structured audit logs.
   * @throws {AdminUserNotFoundException} When the user does not exist or is already soft-deleted.
   */
  @Delete('users/:userId')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a user account',
    description: 'Soft deletes a user account and their associated data.',
  })
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'Account successfully soft-deleted.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found or already deleted.',
  })
  async deleteAccount(
    @Param('userId') userId: string,
    @Body() dto: DeleteAccountRequestDto,
  ): Promise<void> {
    await this.adminService.deleteAccount(userId, dto.reason);
  }

  /**
   * Grants credits to a user account. Callable only by authorized GCP administrators
   * via Google Cloud OIDC ID tokens (`AdminOidcAuthGuard`) — no user JWT is accepted.
   *
   * @param dto - Grant payload: target `userId`, `amount`, `source`, and optional `referenceId` / `expiryDays`.
   * @returns The newly created ledger entry recording the credit grant.
   * @throws {InvalidCreditSourceException} When the system-only `LIKE_USAGE` credit source is supplied.
   */
  @Post('credits/grant')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Grant credits to a user (Admin)',
    description:
      'Awards credits to a specified user. Requires Google Cloud OIDC ID token with authorized GCP IAM project roles (AdminOidcAuthGuard). Not accessible via user JWTs.',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Credits successfully granted; ledger entry returned.',
    type: CreditLedgerResponseDto,
  })
  @UseGuards(RequireTimezoneGuard)
  @SerializeExpose(CreditLedgerResponseDto)
  async grantCredits(
    @Body() dto: GrantCreditsRequestDto,
  ): Promise<CreditLedgerResponseDto> {
    // RequireTimezoneGuard validates the x-timezone header on ingress; admin grants
    // intentionally pass undefined timezone so expiry defaults to UTC days if supplied.
    return this.creditsService.grantCredits(dto, undefined);
  }

  /**
   * Consumes (deducts) credits from a user's account. Callable only by authorized
   * administrators via Google Cloud OIDC ID tokens — no user JWT is accepted on this route.
   *
   * @param dto - Consume payload: target `userId`, `amount`, and `referenceId`.
   * @returns The newly created ledger entry recording the debit transaction.
   * @throws {InsufficientCreditsException} When the user's current balance is insufficient to cover the requested amount.
   */
  @Post('credits/consume')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Consume credits from a user (Admin)',
    description:
      'Deducts credits from a specified user. Requires Google Cloud OIDC ID token with authorized GCP IAM project roles (AdminOidcAuthGuard). Not accessible via user JWTs.',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Credits successfully consumed; debit ledger entry returned.',
    type: CreditLedgerResponseDto,
  })
  @UseGuards(RequireTimezoneGuard)
  @SerializeExpose(CreditLedgerResponseDto)
  async consumeCredits(
    @Body() dto: ConsumeCreditsRequestDto,
  ): Promise<CreditLedgerResponseDto> {
    return this.creditsService.consumeCredits(dto);
  }

  /**
   * Bypasses standard external OAuth or OTP checks to authenticate a developer during testing.
   *
   * Callable only by authorized GCP administrators via Google Cloud ID tokens in non-production environments.
   * In production, this endpoint is strictly blocked with a 404 NotFoundException via `@NonProductionOnly()`.
   *
   * @param dto - The developer user's identifier (email or phone).
   * @param clientIp - Optional client IP address from request headers.
   * @param userAgent - Optional client user-agent string.
   * @param deviceId - Optional unique device identifier.
   * @returns The authenticated user details and JWT access and refresh tokens.
   */
  @Post('dev-login')
  @NonProductionOnly()
  @Throttle(AUTH_DEV_LOGIN_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Developer login for testing purposes (Admin)',
    description:
      'Bypasses OAuth/OTP checks to authenticate a developer during testing. Requires GCP OIDC ID token with admin permissions. Disabled in production environments.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Dev user successfully authenticated',
    type: UserAuthResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description:
      'Endpoint not available in production, or developer credential not found.',
  })
  @ApiResponse({
    status: HttpStatus.TOO_MANY_REQUESTS,
    description: 'Too many dev-login attempts; rate limit exceeded',
  })
  @SerializeExpose(UserAuthResponseDto)
  async devLogin(
    @Body() dto: DevLoginRequestDto,
    @ClientIp() clientIp?: string,
    @UserAgent() userAgent?: string,
    @DeviceId() deviceId?: string,
  ): Promise<UserAuthResponseDto> {
    return this.authService.devLogin(dto, {
      ipAddress: clientIp,
      userAgent,
      deviceId,
    });
  }

  /**
   * Truncates database contents for internal and staging testing from scratch.
   *
   * Callable only by authorized GCP administrators via Google Cloud ID tokens in non-production environments.
   * In production, this endpoint is strictly blocked with a 404 NotFoundException via `@NonProductionOnly()`.
   * Completely excluded from Swagger and Redoc documentation via `@ApiExcludeEndpoint()`.
   *
   * @param dto - Container with confirmation phrase and optional reason.
   * @returns Summary of truncated tables and timestamp.
   */
  @Post('database/truncate')
  @NonProductionOnly()
  @ApiExcludeEndpoint()
  @HttpCode(HttpStatus.OK)
  @SerializeExpose(TruncateDatabaseResponseDto)
  async truncateDatabase(
    @Body() dto: TruncateDatabaseRequestDto,
  ): Promise<TruncateDatabaseResponseDto> {
    return this.adminService.truncateDatabase(dto);
  }
}
