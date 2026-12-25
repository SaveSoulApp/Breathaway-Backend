import {
  Injectable,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { IdentityType, LikeStatus, Prisma, UserProfile } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';

import {
  ProfileAlreadyExistsException,
  ProfileNotFoundException,
} from './application/exceptions';
import {
  CreateProfileRequestDto,
  PatchProfileRequestDto,
  UpdateProfileRequestDto,
} from './dto';
import { USER_DELETED_EVENT, UserDeletedEvent } from './events';

/**
 * Owns the business logic for user profile lifecycle — creation, retrieval,
 * mutation, and account-level soft deletion.
 *
 * Write operations emit an audit log event via the inherited `emitAuditLog`
 * helper. The `deleteProfile` method goes beyond the profile record itself,
 * cascading a soft delete across identities, auth credentials, and devices
 * within a single Prisma transaction.
 */
@Injectable()
export class ProfilesService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
    @Optional()
    private readonly jwtAuthCacheService?: JwtAuthCacheService,
  ) {
    super(logger);
  }

  /**
   * Creates a new profile for the authenticated user and records the event in
   * the audit log.
   *
   * Enforces a one-profile-per-user constraint by querying before inserting.
   * An ISO 8601 `dateOfBirth` string, if provided, is parsed to a `Date`
   * object before persistence — raw string storage is intentionally avoided.
   * Encrypts sensitive PII (firstName, lastName) using AES-256-GCM envelope encryption.
   *
   * @param userId - ULID of the authenticated user who owns this profile.
   * @param createProfileDto - Display name, date of birth, and any other
   *                           initial profile fields.
   * @returns The newly persisted `UserProfile` record with decrypted fields.
   * @throws {ConflictException} When a profile already exists for the given user.
   */
  async createProfile(
    userId: string,
    createProfileDto: CreateProfileRequestDto,
  ): Promise<UserProfile> {
    const ctx = { userId };
    this.logger.log('Profile creation started', { ...ctx, step: 'init' });

    // Check if profile already exists
    const existingProfile = await this.prisma.userProfile.findUnique({
      where: { userId },
    });

    if (existingProfile) {
      this.logger.warn('Profile creation failed: already exists', {
        ...ctx,
        step: 'duplicate_check',
      });
      throw new ProfileAlreadyExistsException(userId);
    }
    this.logger.debug('Duplicate check passed', {
      ...ctx,
      step: 'duplicate_check',
    });

    try {
      const [encryptedFirstName, encryptedLastName] = await Promise.all([
        this.identityCryptoService.encryptText(
          createProfileDto.firstName.trim(),
          CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
        ),
        createProfileDto.lastName?.trim()
          ? this.identityCryptoService.encryptText(
              createProfileDto.lastName.trim(),
              CRYPTO_AAD.USER_PROFILE_LAST_NAME,
            )
          : Promise.resolve(null),
      ]);

      this.assertEncryptedName(encryptedFirstName, 'firstName');
      this.assertEncryptedName(encryptedLastName, 'lastName');

      const profile = await this.prisma.userProfile.create({
        data: {
          userId,
          ...createProfileDto,
          firstName: encryptedFirstName,
          lastName: encryptedLastName,
          dateOfBirth: createProfileDto.dateOfBirth
            ? DateUtil.parse(createProfileDto.dateOfBirth)
            : null,
        },
      });

      this.logger.debug('Profile record persisted', {
        ...ctx,
        step: 'persist_profile',
        profileId: profile.id,
      });

      this.emitAuditLog({
        actionType: AuditActionType.PROFILE_CREATED,
        userId: userId,
      });

      this.logger.event(LOG_EVENT.PROFILE_CREATED, {
        ...ctx,
        profileId: profile.id,
      });
      return {
        ...profile,
        firstName: createProfileDto.firstName.trim(),
        lastName: createProfileDto.lastName?.trim() ?? null,
      };
    } catch (error) {
      this.logger.error('Failed to create profile', {
        ...ctx,
        step: 'persist_profile',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Retrieves the profile belonging to the authenticated user.
   *
   * Looks up by `userId` (the unique FK on the profile record).
   *
   * @param userId - ULID of the user whose profile to fetch.
   * @returns The `UserProfile` record associated with the user.
   * @throws {NotFoundException} When no profile exists for the given user.
   */
  async getProfileByUserId(userId: string): Promise<UserProfile> {
    const ctx = { userId };
    this.logger.debug('Fetching profile by user ID', { ...ctx, step: 'fetch' });

    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      this.logger.warn('Profile not found', { ...ctx, step: 'fetch' });
      throw new ProfileNotFoundException(userId);
    }

    this.logger.debug('Profile fetched successfully', {
      ...ctx,
      step: 'complete',
      profileId: profile.id,
    });
    return profile;
  }

  /**
   * Fully replaces the authenticated user's profile fields (PUT semantics).
   *
   * All fields from `updateProfileDto` overwrite existing values — omitting
   * an optional field sets it to its default, not its current value.
   * An ISO 8601 `dateOfBirth` string is converted to a `Date` before the
   * update; omitting it explicitly sets the column to `null`.
   * Encrypts `firstName` and `lastName` using AES-256-GCM envelope encryption.
   * Emits a `PROFILE_UPDATED` audit event on success.
   *
   * @param userId - ULID of the authenticated user whose profile to replace.
   * @param updateProfileDto - Complete new field values for the profile.
   * @returns The persisted `UserProfile` record (`DecryptionInterceptor` decrypts sensitive fields downstream).
   * @throws {ProfileNotFoundException} When no profile exists for the given user.
   */
  async updateProfile(
    userId: string,
    updateProfileDto: UpdateProfileRequestDto,
  ): Promise<UserProfile> {
    const ctx = { userId };
    this.logger.log('Profile update started', { ...ctx, step: 'init' });

    const existingProfile = await this.prisma.userProfile.findUnique({
      where: { userId },
    });

    if (!existingProfile) {
      this.logger.warn('Profile not found for update', {
        ...ctx,
        step: 'existence_check',
      });
      throw new ProfileNotFoundException(userId);
    }
    this.logger.debug('Profile existence verified', {
      ...ctx,
      step: 'existence_check',
    });

    try {
      const data: Prisma.UserProfileUpdateInput = {
        ...updateProfileDto,
        dateOfBirth: updateProfileDto.dateOfBirth
          ? DateUtil.parse(updateProfileDto.dateOfBirth)
          : null,
      };

      if (updateProfileDto.firstName !== undefined) {
        data.firstName = await this.identityCryptoService.encryptText(
          updateProfileDto.firstName.trim(),
          CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
        );
      }

      if (updateProfileDto.lastName !== undefined) {
        data.lastName = updateProfileDto.lastName?.trim()
          ? await this.identityCryptoService.encryptText(
              updateProfileDto.lastName.trim(),
              CRYPTO_AAD.USER_PROFILE_LAST_NAME,
            )
          : null;
      }

      if (data.firstName !== undefined) {
        this.assertEncryptedName(data.firstName as string, 'firstName');
      }
      if (data.lastName !== undefined) {
        this.assertEncryptedName(data.lastName as string, 'lastName');
      }

      const updatedProfile = await this.prisma.userProfile.update({
        where: { userId },
        data,
      });

      this.logger.debug('Profile record updated', {
        ...ctx,
        step: 'persist_profile',
        profileId: updatedProfile.id,
      });

      this.emitAuditLog({
        actionType: AuditActionType.PROFILE_UPDATED,
        userId: userId,
      });

      this.logger.log('Profile updated successfully', {
        ...ctx,
        step: 'complete',
        profileId: updatedProfile.id,
      });

      return updatedProfile;
    } catch (error) {
      this.logger.error('Failed to update profile', {
        ...ctx,
        step: 'persist_profile',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Partially updates the authenticated user's profile fields (PATCH semantics).
   *
   * Only fields present in `patchProfileDto` are written; absent fields
   * retain their current values. `dateOfBirth`, when provided, is parsed
   * from ISO 8601 to `Date` before persistence — omitting it leaves the
   * existing value unchanged. Emits a `PROFILE_UPDATED` audit event on success.
   *
   * @param userId - ULID of the authenticated user whose profile to patch.
   * @param patchProfileDto - Subset of profile fields to overwrite.
   * @returns The persisted `UserProfile` record (`DecryptionInterceptor` decrypts sensitive fields downstream).
   * @throws {ProfileNotFoundException} When no profile exists for the given user.
   */
  async patchProfile(
    userId: string,
    patchProfileDto: PatchProfileRequestDto,
  ): Promise<UserProfile> {
    const ctx = { userId };
    this.logger.log('Profile patch started', { ...ctx, step: 'init' });

    const existingProfile = await this.prisma.userProfile.findUnique({
      where: { userId },
    });

    if (!existingProfile) {
      this.logger.warn('Profile not found for patch', {
        ...ctx,
        step: 'existence_check',
      });
      throw new ProfileNotFoundException(userId);
    }
    this.logger.debug('Profile existence verified', {
      ...ctx,
      step: 'existence_check',
    });

    // Handle special case for dateOfBirth transformation
    const data: Prisma.UserProfileUpdateInput = { ...patchProfileDto };
    if (patchProfileDto.dateOfBirth) {
      data.dateOfBirth = DateUtil.parse(patchProfileDto.dateOfBirth);
    }
    if (patchProfileDto.firstName !== undefined) {
      data.firstName = await this.identityCryptoService.encryptText(
        patchProfileDto.firstName.trim(),
        CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      );
    }
    if (patchProfileDto.lastName !== undefined) {
      data.lastName = patchProfileDto.lastName?.trim()
        ? await this.identityCryptoService.encryptText(
            patchProfileDto.lastName.trim(),
            CRYPTO_AAD.USER_PROFILE_LAST_NAME,
          )
        : null;
    }

    if (data.firstName !== undefined) {
      this.assertEncryptedName(data.firstName as string, 'firstName');
    }
    if (data.lastName !== undefined) {
      this.assertEncryptedName(data.lastName as string, 'lastName');
    }

    try {
      const patchedProfile = await this.prisma.userProfile.update({
        where: { userId },
        data,
      });

      this.logger.debug('Profile record patched', {
        ...ctx,
        step: 'persist_profile',
        profileId: patchedProfile.id,
      });

      this.emitAuditLog({
        actionType: AuditActionType.PROFILE_UPDATED,
        userId: userId,
      });

      this.logger.log('Profile patched successfully', {
        ...ctx,
        step: 'complete',
        profileId: patchedProfile.id,
      });

      return patchedProfile;
    } catch (error) {
      this.logger.error('Failed to patch profile', {
        ...ctx,
        step: 'persist_profile',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Soft-deletes the user's account and all directly owned data in a single
   * atomic transaction.
   *
   * Sets `deletedAt` on the `User` record and any active `Identity` /
   * `AuthCredential` rows, and flips `isActive` to `false` on all linked
   * `Device` records. The profile row itself is not deleted — it remains
   * associated with the (now-deleted) user for audit and recovery purposes.
   * Emits an `ACCOUNT_DELETED` audit event and `USER_DELETED_EVENT` domain event after the transaction commits.
   *
   * @param userId - ULID of the authenticated user to soft-delete.
   * @throws {ProfileNotFoundException} When no active user exists with the given ID
   *   (either not found or already soft-deleted).
   */
  async deleteProfile(userId: string): Promise<void> {
    const ctx = { userId };
    this.logger.log('Account soft-deletion started', { ...ctx, step: 'init' });

    const existingUser = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!existingUser || existingUser.deletedAt) {
      this.logger.warn('User not found or already deleted', {
        ...ctx,
        step: 'user_check',
      });
      throw new ProfileNotFoundException(userId);
    }
    this.logger.debug('User status verified', { ...ctx, step: 'user_check' });

    try {
      const now = DateUtil.now();

      await this.prisma.$transaction(async (tx) => {
        // Fetch user's identities before detaching so inbound likes and phone-hash blocks are cleaned accurately
        const userIdentities = await tx.identity.findMany({
          where: { userId },
          select: { id: true, type: true, publicValueHash: true },
        });
        const userIdentityIds = userIdentities.map((i) => i.id);
        const primaryPhoneHash =
          userIdentities.find((i) => i.type === IdentityType.PHONE)
            ?.publicValueHash ?? null;

        // 1. Soft delete the user
        await tx.user.update({
          where: { id: userId },
          data: { deletedAt: now },
        });
        this.logger.debug('User record soft-deleted', {
          ...ctx,
          step: 'soft_delete_user',
        });

        // 2. Revoke all active sessions
        await tx.userSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: now },
        });
        this.logger.debug('User sessions revoked', {
          ...ctx,
          step: 'revoke_sessions',
        });

        // 3. Soft delete auth credentials
        await tx.authCredential.updateMany({
          where: { userId, deletedAt: null },
          data: { deletedAt: now },
        });
        this.logger.debug('User auth credentials soft-deleted', {
          ...ctx,
          step: 'soft_delete_credentials',
        });

        // 4. Deactivate all devices
        await tx.device.updateMany({
          where: { userId, isActive: true },
          data: { isActive: false },
        });
        this.logger.debug('User devices deactivated', {
          ...ctx,
          step: 'deactivate_devices',
        });

        // 5. Dissolve active matches and void counterpart likes
        const matches = await tx.match.findMany({
          where: {
            OR: [{ userOneId: userId }, { userTwoId: userId }],
          },
          select: {
            id: true,
            likeOneId: true,
            likeTwoId: true,
            userOneId: true,
            userTwoId: true,
          },
        });

        if (matches.length > 0) {
          const counterpartLikeIds = matches.map((m) =>
            m.userOneId === userId ? m.likeTwoId : m.likeOneId,
          );

          await tx.like.updateMany({
            where: { id: { in: counterpartLikeIds } },
            data: { status: LikeStatus.VOIDED },
          });

          await tx.match.deleteMany({
            where: {
              id: { in: matches.map((m) => m.id) },
            },
          });
        }

        // 6. Soft-delete outbound likes and void inbound pending likes
        await tx.like.updateMany({
          where: { senderUserId: userId },
          data: {
            status: LikeStatus.DELETED,
            deletedAt: now,
          },
        });

        if (userIdentityIds.length > 0) {
          await tx.like.updateMany({
            where: {
              targetIdentityId: { in: userIdentityIds },
              status: LikeStatus.PENDING,
            },
            data: { status: LikeStatus.VOIDED },
          });
        }

        // 7. Update blocks: preserve phone hash if available, otherwise delete phone-less orphan blocks
        if (primaryPhoneHash) {
          await tx.block.updateMany({
            where: { blockedUserId: userId },
            data: {
              blockedPhoneHash: primaryPhoneHash,
              blockedUserId: null,
            },
          });
        } else {
          await tx.block.deleteMany({
            where: { blockedUserId: userId },
          });
        }

        // 8. Detach and soft-delete identities so phone/email credentials can be reclaimed
        if (userIdentityIds.length > 0) {
          await tx.identity.updateMany({
            where: { id: { in: userIdentityIds } },
            data: {
              userId: null,
              isVerified: false,
              deletedAt: now,
            },
          });
          this.logger.debug('User identities detached and soft-deleted', {
            ...ctx,
            step: 'soft_delete_identities',
            count: userIdentityIds.length,
          });
        }
      });

      // Synchronously revoke Redis active JWT cache so existing tokens are rejected immediately
      try {
        await this.jwtAuthCacheService?.revokeAllBefore?.(userId);
        await this.jwtAuthCacheService?.revokeUser(userId);
      } catch (cacheErr) {
        this.logger.warn('Failed to revoke active user JWT cache in Redis', {
          ...ctx,
          step: 'revoke_jwt_cache',
          err: serializeError(cacheErr),
        });
      }

      this.emitAuditLog({
        actionType: AuditActionType.ACCOUNT_DELETED,
        userId: userId,
      });

      this.eventEmitter.emit(USER_DELETED_EVENT, new UserDeletedEvent(userId));

      this.logger.event(LOG_EVENT.ACCOUNT_DELETED, {
        ...ctx,
      });
    } catch (error) {
      this.logger.error('Account soft-deletion transaction failed', {
        ...ctx,
        step: 'persist_transaction',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Asserts that a name value to be persisted is either empty or in encrypted `enc:v1:` format.
   * Prevents raw unencrypted PII strings from being saved to the database.
   *
   * @param value - The value to validate.
   * @param fieldName - The name of the field for error reporting.
   * @throws {InternalServerErrorException} If an unencrypted non-null string is detected.
   */
  private assertEncryptedName(
    value: string | null | undefined,
    fieldName: string,
  ): void {
    if (value && !this.identityCryptoService.isEncryptedText(value)) {
      this.logger.error(
        'Security invariant violation: Attempted to persist unencrypted profile name',
        {
          step: 'assert_encrypted_name',
          fieldName,
        },
      );
      throw new InternalServerErrorException(
        `Security violation: Attempted to persist unencrypted ${fieldName}`,
      );
    }
  }

  /**
   * Checks whether a profile exists for the given user without fetching the
   * full record.
   *
   * Uses a `select: { userId: true }` projection to avoid transferring
   * unnecessary columns — suitable for lightweight existence guards in other
   * services or guards.
   *
   * @param userId - ULID of the user to check.
   * @returns `true` if a profile record exists; `false` otherwise.
   */
  async profileExists(userId: string): Promise<boolean> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { userId: true },
    });
    return !!profile;
  }
}
