import { Controller, Get, HttpStatus, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import {
  RefreshInstagramTokenRequestDto,
  RefreshInstagramTokenResponseDto,
} from './dto';
import { InstagramService } from './instagram.service';

@ApiTags('Instagram')
@SkipClientIdentity()
@ApiStandardErrors()
@Controller({
  path: 'instagram',
  version: ['1'],
})
@UseGuards(AdminOidcAuthGuard)
@ApiBearerAuth('gcp-oidc')
/**
 * Handles HTTP operations for Instagram access-token management under /instagram.
 *
 * All endpoints are restricted to internal administrators via AdminOidcAuthGuard — these routes
 * are not intended for end-user consumption.
 */
export class InstagramController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly instagramService: InstagramService,
  ) {
    super(logger);
  }

  /**
   * Refreshes a caller-supplied Instagram user access token via the Graph API.
   *
   * The new token is returned directly to the caller and is not persisted to GCP
   * Secret Manager, protecting system-level tokens from being overwritten.
   *
   * @param query - The request query parameters containing the active token.
   * @returns The Graph API refresh response including the new access token and its expiry.
   * @throws {InstagramGraphApiException} When the Graph API rejects the token (e.g., token is invalid
   *   or already expired beyond refresh eligibility).
   */
  @Get('refresh-token')
  @ApiOperation({ summary: 'Refresh Instagram user access token' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User access token refreshed successfully',
    type: RefreshInstagramTokenResponseDto,
  })
  @SerializeExpose(RefreshInstagramTokenResponseDto)
  async refresh(
    @Query() query: RefreshInstagramTokenRequestDto,
  ): Promise<RefreshInstagramTokenResponseDto> {
    return this.instagramService.refreshAccessToken(query.token);
  }

  /**
   * Manually refreshes the system-level Instagram access token sourced from environment
   * configuration and persists the updated token to GCP Secret Manager.
   *
   * @deprecated Scheduled token rotation is disabled because the unified Facebook/Instagram
   *   System User token no longer expires. Retained only for manual administrative recovery.
   *
   * @returns The Graph API refresh response including the new token and expiry.
   * @throws {MissingInstagramConfigException} When `INSTAGRAM_ACCESS_TOKEN` is absent
   *   from the environment configuration.
   * @throws {InstagramGraphApiException} When the Graph API rejects the stored token.
   */
  @Get('refresh-env-token')
  @RequireAdminTotp('action')
  @ApiOperation({ summary: 'Refresh Instagram system access token' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'System access token refreshed successfully',
    type: RefreshInstagramTokenResponseDto,
  })
  @SerializeExpose(RefreshInstagramTokenResponseDto)
  async refreshEnvToken(): Promise<RefreshInstagramTokenResponseDto> {
    return this.instagramService.refreshSystemAccessToken();
  }
}
