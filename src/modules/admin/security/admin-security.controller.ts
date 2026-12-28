import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import {
  ADMIN_STEPUP_HEADER,
  ApiStandardErrors,
  RequireAdminTotp,
  SkipClientIdentity,
} from '@common/decorators';
import type { AdminAuthenticatedRequest } from '@common/decorators/current-admin-email.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { AdminSecurityService } from './admin-security.service';
import {
  AdminPrincipal,
  AdminStepUpRequest,
  AdminTotpService,
} from './admin-totp.service';
import {
  AdminSecurityStatusResponseDto,
  AdminStepUpSessionResponseDto,
  AdminUserSecurityResponseDto,
  CreateAdminUserRequestDto,
  TotpBackupCodesResponseDto,
  TotpEnrollmentStartResponseDto,
  UpdateAdminStatusRequestDto,
  VerifyTotpCodeRequestDto,
} from './dto';

@ApiTags('Admin - Security')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'admin/security',
  version: ['1'],
})
export class AdminSecurityController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly adminSecurityService: AdminSecurityService,
    private readonly adminTotpService: AdminTotpService,
  ) {
    super(logger);
  }

  @Get('me')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get current administrator TOTP and step-up status',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminSecurityStatusResponseDto,
  })
  @SerializeExpose(AdminSecurityStatusResponseDto)
  async getMyStatus(
    @Req() request: AdminAuthenticatedRequest,
    @Headers(ADMIN_STEPUP_HEADER) stepUpToken?: string,
  ): Promise<AdminSecurityStatusResponseDto> {
    return this.adminSecurityService.getMySecurityStatus(
      this.extractPrincipal(request),
      stepUpToken,
    );
  }

  @Post('totp/enroll/start')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Start TOTP enrollment for the current administrator',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: TotpEnrollmentStartResponseDto,
  })
  @SerializeExpose(TotpEnrollmentStartResponseDto)
  async startEnrollment(
    @Req() request: AdminAuthenticatedRequest,
  ): Promise<TotpEnrollmentStartResponseDto> {
    return this.adminTotpService.startEnrollment(
      this.extractPrincipal(request),
    );
  }

  @Post('totp/enroll/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Confirm TOTP enrollment and receive one-time backup codes',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: TotpBackupCodesResponseDto,
  })
  @SerializeExpose(TotpBackupCodesResponseDto)
  async confirmEnrollment(
    @Req() request: AdminAuthenticatedRequest,
    @Body() dto: VerifyTotpCodeRequestDto,
  ): Promise<TotpBackupCodesResponseDto> {
    return this.adminTotpService.confirmEnrollment(
      this.extractPrincipal(request),
      dto.code,
    );
  }

  @Post('totp/backup-codes/regenerate')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Regenerate one-time recovery backup codes (requires fresh TOTP)',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: TotpBackupCodesResponseDto,
  })
  @SerializeExpose(TotpBackupCodesResponseDto)
  async regenerateBackupCodes(
    @Req() request: AdminAuthenticatedRequest & AdminStepUpRequest,
  ): Promise<TotpBackupCodesResponseDto> {
    return this.adminTotpService.regenerateBackupCodes(
      this.extractPrincipal(request),
      request.resolvedAdminUser,
    );
  }

  @Post('step-up')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { limit: 8, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Create a 15-minute step-up session token for Tier 2 reads',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminStepUpSessionResponseDto,
  })
  @SerializeExpose(AdminStepUpSessionResponseDto)
  async createStepUpSession(
    @Req() request: AdminAuthenticatedRequest,
    @Body() dto: VerifyTotpCodeRequestDto,
  ): Promise<AdminStepUpSessionResponseDto> {
    return this.adminTotpService.createStepUpSession(
      this.extractPrincipal(request),
      dto.code,
    );
  }

  @Delete('step-up')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Revoke the active step-up session token',
  })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async revokeStepUpSession(
    @Req() request: AdminAuthenticatedRequest,
    @Headers(ADMIN_STEPUP_HEADER) stepUpToken?: string,
  ): Promise<void> {
    await this.adminTotpService.revokeStepUpSession(
      this.extractPrincipal(request),
      stepUpToken,
    );
  }

  @Get('admins')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List all provisioned administrators and their TOTP status',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: [AdminUserSecurityResponseDto],
  })
  @SerializeExpose(AdminUserSecurityResponseDto)
  async listAdmins(): Promise<AdminUserSecurityResponseDto[]> {
    return this.adminSecurityService.listAdminUsers();
  }

  @Post('admins')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Add a new administrator record (requires fresh TOTP)',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    type: AdminUserSecurityResponseDto,
  })
  @SerializeExpose(AdminUserSecurityResponseDto)
  async addAdmin(
    @Req() request: AdminAuthenticatedRequest,
    @Body() dto: CreateAdminUserRequestDto,
  ): Promise<AdminUserSecurityResponseDto> {
    return this.adminSecurityService.addAdminUser(
      dto,
      this.extractPrincipal(request),
    );
  }

  @Patch('admins/:id/status')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enable or disable an administrator account (requires fresh TOTP)',
  })
  @ApiParam({ name: 'id', description: 'AdminUser ULID' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminUserSecurityResponseDto,
  })
  @SerializeExpose(AdminUserSecurityResponseDto)
  async updateAdminStatus(
    @Req() request: AdminAuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: UpdateAdminStatusRequestDto,
  ): Promise<AdminUserSecurityResponseDto> {
    return this.adminSecurityService.updateAdminStatus(
      id,
      dto,
      this.extractPrincipal(request),
    );
  }

  @Post('admins/:id/totp/reset')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Reset TOTP credentials for an administrator (requires fresh TOTP)',
  })
  @ApiParam({ name: 'id', description: 'AdminUser ULID' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: AdminUserSecurityResponseDto,
  })
  @SerializeExpose(AdminUserSecurityResponseDto)
  async resetAdminTotp(
    @Req() request: AdminAuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<AdminUserSecurityResponseDto> {
    return this.adminSecurityService.resetAdminTotp(
      id,
      this.extractPrincipal(request),
    );
  }

  private extractPrincipal(request: AdminAuthenticatedRequest): AdminPrincipal {
    const adminUser = request.adminUser;
    if (!adminUser) {
      throw new UnauthorizedException(
        'Admin identity missing from request context',
      );
    }
    return {
      email: adminUser.email,
      sub: adminUser.sub,
      name: adminUser.name,
    };
  }
}
