import { Body, Controller, HttpStatus, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { ApiStandardErrors, CurrentUserId } from '@common/decorators';
import { JwtAuthGuard } from '@common/guards/jwt-auth.guard';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import { OTP_GENERATE_THROTTLE, OTP_VERIFY_THROTTLE } from './constants';
import { OtpResponseDto, VerifyOtpDto, VerifyOtpResponseDto } from './dto';
import { OneTimePasswordsService } from './one-time-passwords.service';

@ApiTags('One Time Passwords')
@ApiStandardErrors()
@Controller({
  path: 'one-time-passwords',
  version: ['1'],
})
/**
 * Handles HTTP operations for the /one-time-passwords resource.
 *
 * All endpoints require a valid JWT — OTPs are bound to the authenticated
 * user's ID and are used to generate short-lived, single-use slug tokens wrapped
 * in natural-language messages for out-of-band Instagram DM identity verification.
 */
export class OneTimePasswordsController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly oneTimePasswordsService: OneTimePasswordsService,
  ) {
    super(logger);
  }

  /**
   * Generates a new OTP for the authenticated user and stores it in Redis
   * with a configurable TTL.
   *
   * A rate limit window prevents users from requesting OTPs faster than the
   * configured `OTP_RATE_LIMIT_TTL` interval. The plain-text OTP is returned
   * once and never stored — only its hash is persisted in Redis.
   *
   * @returns The generated OTP string, natural-language DM message, and TTL in seconds.
   * @throws {OtpRateLimitExceededException} When the user has already generated an OTP
   *   within the active rate-limit window.
   */
  @Post('generate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle(OTP_GENERATE_THROTTLE)
  @ApiOperation({ summary: 'Generate a new OTP for the current user' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'OTP generated successfully',
    type: OtpResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.TOO_MANY_REQUESTS,
    description: 'Rate limit exceeded for generating OTP',
  })
  @SerializeExpose(OtpResponseDto)
  async generateOtp(@CurrentUserId() userId: string): Promise<OtpResponseDto> {
    const { otp, message, expiresIn } =
      await this.oneTimePasswordsService.generateAndStoreOtp(userId);

    return {
      otp,
      message,
      expiresIn,
    };
  }

  /**
   * Verifies and consumes a plaintext OTP owned by the authenticated user.
   *
   * The OTP is deleted from Redis immediately upon successful verification,
   * making it single-use. Ownership is bound to `@CurrentUserId()` so callers
   * can only verify and consume OTPs issued to their own account.
   *
   * @param currentUserId - Authenticated user's ID resolved from the JWT.
   * @param body - Contains the plaintext OTP string to verify.
   * @returns The authenticated user ID associated with the verified OTP.
   * @throws {InvalidOtpException} When the OTP does not exist in Redis (never
   *   issued, already consumed, expired, or issued to a different user).
   */
  @Post('verify')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle(OTP_VERIFY_THROTTLE)
  @ApiOperation({ summary: 'Verify an OTP' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'OTP verified successfully',
    type: VerifyOtpResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid or expired OTP',
  })
  @SerializeExpose(VerifyOtpResponseDto)
  async verifyOtp(
    @CurrentUserId() currentUserId: string,
    @Body() body: VerifyOtpDto,
  ): Promise<VerifyOtpResponseDto> {
    const userId = await this.oneTimePasswordsService.verifyAndConsumeOtp(
      body.otp,
      currentUserId,
    );
    return { userId };
  }
}
