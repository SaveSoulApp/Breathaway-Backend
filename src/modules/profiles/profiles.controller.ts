import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { CurrentUserId, ApiStandardErrors } from '@common/decorators';
import { JwtAuthGuard } from '@common/guards';
import { DecryptResponse, SerializeExpose } from '@common/interceptors';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import {
  CreateProfileRequestDto,
  PatchProfileRequestDto,
  ProfileResponseDto,
  UpdateProfileRequestDto,
} from './dto';
import { ProfilesService } from './profiles.service';

/**
 * Handles HTTP operations for the /profiles resource.
 *
 * All endpoints require a valid JWT — the authenticated user's ID is resolved
 * from the token via the `@CurrentUserId()` decorator and cannot be overridden
 * by the caller. Write operations (POST, PUT, PATCH, DELETE) are scoped
 * exclusively to the authenticated user's own profile.
 */
@ApiTags('Profiles')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@DecryptResponse({
  firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  lastName: CRYPTO_AAD.USER_PROFILE_LAST_NAME,
})
@ApiStandardErrors()
@Controller({
  path: 'profiles',
  version: ['1'],
})
export class ProfilesController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly profilesService: ProfilesService,
  ) {
    super(logger);
  }

  /**
   * Creates a profile for the authenticated user.
   *
   * Each user may have at most one profile — submitting a second creation
   * request while a profile already exists returns a 409 Conflict.
   *
   * @returns The newly created `ProfileResponseDto`.
   * @throws {ConflictException} When a profile already exists for the authenticated user.
   * @throws {BadRequestException} When the request body fails validation.
   */
  @Post()
  @ApiOperation({ summary: 'Create user profile' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Profile created successfully',
    type: ProfileResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'Profile already exists',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid input data',
  })
  @SerializeExpose(ProfileResponseDto)
  async createProfile(
    @CurrentUserId() userId: string,
    @Body() createProfileDto: CreateProfileRequestDto,
  ) {
    return this.profilesService.createProfile(userId, createProfileDto);
  }

  /**
   * Returns the profile belonging to the authenticated user.
   *
   * @returns The authenticated user's `ProfileResponseDto`.
   * @throws {NotFoundException} When the authenticated user has no profile yet.
   */
  @Get()
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Profile retrieved successfully',
    type: ProfileResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Profile not found',
  })
  @SerializeExpose(ProfileResponseDto)
  async getMyProfile(@CurrentUserId() userId: string) {
    return this.profilesService.getProfileByUserId(userId);
  }

  /**
   * Fully replaces the authenticated user's profile (PUT semantics).
   *
   * All fields in the request body overwrite existing values — omitting an
   * optional field resets it to its default, not its current persisted value.
   *
   * @returns The fully updated `ProfileResponseDto`.
   * @throws {NotFoundException} When the authenticated user has no profile yet.
   */
  @Put()
  @ApiOperation({ summary: 'Update profile (full replacement)' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Profile updated successfully',
    type: ProfileResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Profile not found',
  })
  @SerializeExpose(ProfileResponseDto)
  async updateProfile(
    @CurrentUserId() userId: string,
    @Body() updateProfileDto: UpdateProfileRequestDto,
  ) {
    return this.profilesService.updateProfile(userId, updateProfileDto);
  }

  /**
   * Partially updates the authenticated user's profile (PATCH semantics).
   *
   * Only the supplied fields are overwritten; absent fields retain their
   * current persisted values.
   *
   * @returns The patched `ProfileResponseDto`.
   * @throws {NotFoundException} When the authenticated user has no profile yet.
   */
  @Patch()
  @ApiOperation({ summary: 'Patch profile (partial update)' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Profile patched successfully',
    type: ProfileResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Profile not found',
  })
  @SerializeExpose(ProfileResponseDto)
  async patchProfile(
    @CurrentUserId() userId: string,
    @Body() patchProfileDto: PatchProfileRequestDto,
  ) {
    return this.profilesService.patchProfile(userId, patchProfileDto);
  }

  /**
   * Soft-deletes the authenticated user's account and all associated data.
   *
   * @deprecated Use DELETE /api/v1/auth/me instead for full account deletion.
   * This is a non-reversible, cascading operation — identities, auth
   * credentials, and devices are also deactivated in the same transaction.
   * Returns 204 No Content on success.
   *
   * @throws {NotFoundException} When the authenticated user does not exist or
   *   has already been deleted.
   */
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete profile (Deprecated)',
    description:
      'Soft-deletes the authenticated user profile. Deprecated: Use DELETE /api/v1/auth/me for GDPR/right-to-be-forgotten full account deletion.',
    deprecated: true,
  })
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'Profile deleted successfully',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Profile not found',
  })
  async deleteProfile(@CurrentUserId() userId: string) {
    await this.profilesService.deleteProfile(userId);
  }
}
