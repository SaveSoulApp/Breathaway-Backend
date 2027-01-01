import { createHash } from 'crypto';

import { Injectable } from '@nestjs/common';
import { Identity, IdentityType, Prisma } from '@prisma/client';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CryptoUtils } from '@core/crypto/crypto.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { RedisService } from '@infrastructure/redis';
import { AuditActionType } from '@modules/audit/dto';
import { PubSubEvent, PubSubTopic } from '@modules/pubsub/enums';
import { PubSubPublisherService } from '@modules/pubsub/pubsub-publisher.service';

import {
  IdentityAlreadyClaimedException,
  IdentityAlreadyExistsException,
  IdentityAlreadyVerifiedException,
  IdentityNotFoundException,
} from './application/exceptions';
import {
  CreateIdentityRequestDto,
  LookupIdentityRequestDto,
  UpdateIdentityRequestDto,
} from './dto';
import {
  IDENTITY_ADDED_EVENT,
  IDENTITY_REMOVED_EVENT,
  IdentityAddedEvent,
  IdentityRemovedEvent,
} from './events';

/**
 * Owns the business logic for creating, reading, updating, verifying, and deleting
 * a user's contact identities (phone numbers, email addresses, social handles).
 *
 * **Encryption model**: plaintext `publicValue` and `platformId` are never stored
 * directly. All writes go through `IdentityCryptoService` which produces a ciphertext
 * envelope plus a deterministic HMAC hash used for equality lookups. Only the hash and
 * a masked display string are stored in the clear.
 *
 * This service is exported from `IdentitiesModule` so auth and matching modules can call
 * `claimOrCreateIdentity`, `getDecryptedPublicValue`, and `findByPublicValue` without
 * depending on the full module graph.
 */
@Injectable()
export class IdentitiesService extends BaseService {
  private static readonly PENDING_INSTAGRAM_TTL_SECONDS = 900; // 15 minutes

  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly encryption: IdentityCryptoService,
    private readonly pubSubPublisher: PubSubPublisherService,
    private readonly redisService: RedisService,
  ) {
    super(logger);
  }

  // ----- Redis pending Instagram helpers -----

  private getPendingInstagramRedisKey(userId: string): string {
    return `pending_identity:instagram:${userId}`;
  }

  /**
   * Stores an unverified Instagram handle as an ephemeral verification intent in Redis.
   *
   * By keeping unverified Instagram handles in Redis rather than PostgreSQL, we prevent
   * squatting or locking the handle to a user who may have mistyped it or abandoned the flow.
   *
   * @param userId - ULID of the user attempting verification.
   * @param handle - Plaintext Instagram handle entered by the user.
   */
  async setPendingInstagramHandle(
    userId: string,
    handle: string,
  ): Promise<void> {
    const key = this.getPendingInstagramRedisKey(userId);
    await this.redisService.set(
      key,
      handle.trim(),
      'EX',
      IdentitiesService.PENDING_INSTAGRAM_TTL_SECONDS,
    );
  }

  /**
   * Retrieves the pending unverified Instagram handle stored in Redis for the given user, if any.
   *
   * @param userId - ULID of the user.
   * @returns The raw pending Instagram handle string, or null if expired or not set.
   */
  async getPendingInstagramHandle(userId: string): Promise<string | null> {
    const key = this.getPendingInstagramRedisKey(userId);
    return this.redisService.get(key);
  }

  /**
   * Clears the ephemeral pending Instagram handle from Redis upon successful verification or deletion.
   *
   * @param userId - ULID of the user.
   */
  async clearPendingInstagramHandle(userId: string): Promise<void> {
    const key = this.getPendingInstagramRedisKey(userId);
    await this.redisService.del(key);
  }

  private isActivelyOwned(identity: Identity): boolean {
    return identity.userId !== null && identity.isVerified;
  }

  /**
   * Evaluates an existing identity during a create or claim flow to ensure it isn't
   * actively owned by someone else. Logs a warning if an unverified identity is being reassigned.
   *
   * @throws {IdentityAlreadyExistsException} during create if the identity is verified.
   * @throws {IdentityAlreadyClaimedException} during claim if the identity is verified and owned by someone else.
   */
  private checkAndLogReassignment(
    existing: Identity,
    userId: string,
    context: 'create' | 'claim',
  ) {
    // Direct unverified POST /identities creation must never hijack another user's row
    // (verified or unverified) or duplicate the caller's own row.
    if (context === 'create' && existing.userId !== null) {
      throw new IdentityAlreadyExistsException();
    }
    if (
      context === 'claim' &&
      this.isActivelyOwned(existing) &&
      existing.userId !== userId
    ) {
      throw new IdentityAlreadyClaimedException();
    }

    if (existing.userId && existing.userId !== userId) {
      this.logger.warn('Reassigning unverified identity from another user', {
        identityId: existing.id,
        previousUserId: existing.userId,
        newUserId: userId,
        step: 'reassign_check',
        context,
      });
    }
  }

  /**
   * Registers a new identity for a user, or claims an existing unowned record.
   *
   * For `IdentityType.INSTAGRAM`, avoids creating an unverified DB row (preventing handle
   * squatting and pre-verification ownership enumeration): validates that the caller does not
   * already hold a verified Instagram identity, stores the pending handle in Redis, and
   * returns a synthetic `pending_${userId}_instagram` payload until DM OTP verification completes.
   *
   * For other identity types, if an identity of the same type matches `publicValueHash` or
   * `platformIdHash` and is not actively owned, claims it rather than inserting a duplicate;
   * actively owned duplicates are rejected with `IdentityAlreadyExistsException`.
   *
   * @param userId - ULID of the authenticated user claiming ownership.
   * @param dto    - Identity type, raw public value, and optional platform ID.
   * @returns The created, claimed, or pending identity in masked form (no plaintext values).
   * @throws {IdentityAlreadyVerifiedException} When adding an Instagram handle while the user
   *   already has a verified Instagram identity.
   * @throws {IdentityAlreadyExistsException} When an active identity with the same type and value or
   *   platform ID is already owned by another user.
   */
  async create(userId: string, dto: CreateIdentityRequestDto) {
    const ctx = { userId, identityType: dto.type };

    // --- Ephemeral Instagram flow ---
    // For Instagram, we do NOT allocate a database row with userId until verified via DM OTP.
    // This prevents unverified handles from squatting or hanging in PostgreSQL, and avoids
    // leaking whether a handle is already owned by another user before DM ownership is proved.
    if (dto.type === IdentityType.INSTAGRAM) {
      // Check if caller already has a verified Instagram identity
      const userVerified = await this.prisma.identity.findFirst({
        where: {
          userId,
          type: dto.type,
          isVerified: true,
          deletedAt: null,
        },
      });

      if (userVerified) {
        throw new IdentityAlreadyVerifiedException(
          'You already have a verified Instagram identity',
        );
      }

      const publicValueData = await this.encryption.processPublicValue(
        dto.publicValue,
        dto.type,
      );

      await this.setPendingInstagramHandle(userId, dto.publicValue);

      this.logger.debug(
        'Stored pending Instagram verification intent in Redis',
        {
          ...ctx,
          step: 'store_pending_instagram',
          maskedValue: publicValueData.publicValueMasked,
        },
      );

      return {
        id: `pending_${userId}_instagram`,
        type: IdentityType.INSTAGRAM,
        publicValueMasked: publicValueData.publicValueMasked,
        isVerified: false,
        verifiedAt: null,
        createdAt: DateUtil.now(),
        deletedAt: null,
        userId,
      };
    }

    const publicValueData = await this.encryption.processPublicValue(
      dto.publicValue,
      dto.type,
    );
    let platformIdData: Partial<
      Awaited<ReturnType<IdentityCryptoService['processPlatformId']>>
    > = {};
    const orConditions: Prisma.IdentityWhereInput[] = [
      { publicValueHash: publicValueData.publicValueHash },
    ];

    if (dto.platformId) {
      const processed = await this.encryption.processPlatformId(dto.platformId);
      platformIdData = processed;
      orConditions.push({
        platformIdHash: processed.platformIdHash,
      });
    }

    let identity: Identity;
    try {
      identity = await this.prisma.$transaction(async (tx) => {
        // Check for existing active identity of same type & hash
        const existing = await tx.identity.findFirst({
          where: {
            type: dto.type,
            OR: orConditions,
          },
        });
        if (existing) {
          this.checkAndLogReassignment(existing, userId, 'create');

          return await tx.identity.update({
            where: { id: existing.id },
            data: {
              userId,
              isVerified: false,
              deletedAt: null,
              ...publicValueData,
              ...platformIdData,
            },
          });
        }

        return await tx.identity.create({
          data: {
            type: dto.type,
            userId,
            isVerified: false,
            ...publicValueData,
            ...platformIdData,
          },
        });
      });
    } catch (error) {
      this.logger.error('Failed to create identity', {
        ...ctx,
        step: 'persist_identity',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.IDENTITY_CREATED,
      userId: userId,
      resourceId: identity.id,
      metadata: {
        identityType: identity.type,
        maskedValue: identity.publicValueMasked,
        publicValueHash: CryptoUtils.toHex(identity.publicValueHash),
      },
    });

    this.logger.event(LOG_EVENT.IDENTITY_CREATED, {
      ...ctx,
      identityId: identity.id,
    });

    this.eventEmitter.emit(
      IDENTITY_ADDED_EVENT,
      new IdentityAddedEvent(
        userId,
        identity.type,
        identity.publicValueMasked ?? '',
        identity.isVerified,
      ),
    );

    return this.toMaskedResponse(identity);
  }

  /**
   * Lists all non-deleted identities belonging to the given user, ordered by creation date.
   *
   * Returns masked representations only — no decryption is performed.
   *
   * @param userId - ULID of the user whose identities to list.
   * @returns Array of masked identity objects, newest first.
   */
  async findAllByUser(userId: string) {
    const identities = await this.prisma.identity.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      // Pagination cap: a user's identity count is bounded; 50 is a safe ceiling.
      take: 50,
      // Select only the fields that toMaskedResponse needs — crypto columns are
      // deliberately excluded at the DB layer rather than stripped in the mapping.
      select: {
        id: true,
        type: true,
        publicValueMasked: true,
        isVerified: true,
        verifiedAt: true,
        createdAt: true,
        deletedAt: true,
        userId: true,
      },
    });

    return identities.map((id) => this.toMaskedResponse(id));
  }

  /**
   * Lists all non-deleted identities for the user with plaintext values decrypted.
   *
   * Decrypts both `publicValue` and `platformId` (when present) for every row via the
   * crypto service — cost scales linearly with the number of identities. Avoid calling
   * this in tight loops or background jobs that process many users.
   *
   * @param userId - ULID of the user whose complete identities to list.
   * @returns Array of complete identity objects including decrypted `publicValue` and `platformId`.
   */
  async findAllCompleteByUser(userId: string) {
    const identities = await this.prisma.identity.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      // Pagination cap: mirrors findAllByUser.
      take: 50,
      // Select only fields required for the masked response shape and decryption.
      // publicValueHash / platformIdHash are intentionally excluded here as they
      // are not used in this code path (decryption uses ciphertext, not the hash).
      select: {
        id: true,
        type: true,
        publicValueMasked: true,
        isVerified: true,
        verifiedAt: true,
        createdAt: true,
        deletedAt: true,
        userId: true,
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
        platformIdCiphertext: true,
        platformIdIv: true,
        platformIdTag: true,
        platformIdWrappedKey: true,
        platformIdKeyId: true,
      },
    });

    return Promise.all(
      identities.map(async (identity) => {
        const publicValue = await this.encryption.decryptPublicValue({
          publicValueCiphertext: identity.publicValueCiphertext,
          publicValueIv: identity.publicValueIv,
          publicValueTag: identity.publicValueTag,
          publicValueWrappedKey: identity.publicValueWrappedKey,
          publicValueKeyId: identity.publicValueKeyId,
        });

        let platformId: string | null = null;
        if (
          identity.platformIdCiphertext &&
          identity.platformIdIv &&
          identity.platformIdTag &&
          identity.platformIdWrappedKey &&
          identity.platformIdKeyId
        ) {
          platformId = await this.encryption.decryptPlatformId({
            platformIdCiphertext: identity.platformIdCiphertext,
            platformIdIv: identity.platformIdIv,
            platformIdTag: identity.platformIdTag,
            platformIdWrappedKey: identity.platformIdWrappedKey,
            platformIdKeyId: identity.platformIdKeyId,
          });
        }

        return {
          ...this.toMaskedResponse(identity),
          publicValue,
          platformId,
        };
      }),
    );
  }

  /**
   * Retrieves a single identity by ID in masked form, enforcing ownership.
   *
   * @param id     - ULID of the identity.
   * @param userId - ULID of the user who must own it.
   * @returns Masked identity record.
   * @throws {IdentityNotFoundException} When no non-deleted identity with the given ID exists for this user.
   */
  async findOne(id: string, userId: string) {
    const identity = await this.findOwnedOrFail(id, userId);
    return this.toMaskedResponse(identity);
  }

  /**
   * Retrieves a single identity by ID with plaintext `publicValue` and `platformId` decrypted.
   *
   * Performs live decryption; values are not cached on the service layer.
   *
   * @param id     - ULID of the identity.
   * @param userId - ULID of the user who must own it.
   * @returns Complete identity record with decrypted values.
   * @throws {IdentityNotFoundException} When no non-deleted identity with the given ID exists for this user.
   */
  async findOneComplete(id: string, userId: string) {
    const identity = await this.findOwnedOrFail(id, userId);

    const publicValue = await this.encryption.decryptPublicValue({
      publicValueCiphertext: identity.publicValueCiphertext,
      publicValueIv: identity.publicValueIv,
      publicValueTag: identity.publicValueTag,
      publicValueWrappedKey: identity.publicValueWrappedKey,
      publicValueKeyId: identity.publicValueKeyId,
    });

    let platformId: string | null = null;
    if (
      identity.platformIdCiphertext &&
      identity.platformIdIv &&
      identity.platformIdTag &&
      identity.platformIdWrappedKey &&
      identity.platformIdKeyId
    ) {
      platformId = await this.encryption.decryptPlatformId({
        platformIdCiphertext: identity.platformIdCiphertext,
        platformIdIv: identity.platformIdIv,
        platformIdTag: identity.platformIdTag,
        platformIdWrappedKey: identity.platformIdWrappedKey,
        platformIdKeyId: identity.platformIdKeyId,
      });
    }

    return {
      ...this.toMaskedResponse(identity),
      publicValue,
      platformId,
    };
  }

  /**
   * Updates the `publicValue` and/or `platformId` of an owned identity.
   *
   * If neither field is provided the existing record is returned unchanged without a DB write.
   * Before writing, duplicate detection checks all other active identities of the same type.
   * Whenever `publicValue` or `platformId` changes, verification state is forcibly cleared
   * (`isVerified = false`, `verifiedAt = null`) so an already-verified identity cannot be
   * reassigned to an unverified value without re-verification. If another
   * non-actively-owned duplicate matches the new hash, that duplicate is soft-deleted,
   * unbound (`userId = null`), and hash-mangled (`SHA-256(hash || duplicate.id)`) inside
   * the transaction to release composite unique constraints.
   *
   * @param id     - ULID of the identity to update.
   * @param userId - ULID of the user who must own it.
   * @param dto    - Fields to update; at least one of `publicValue` or `platformId` must be set
   *                 for any write to occur.
   * @returns The updated identity in masked form.
   * @throws {IdentityNotFoundException} When no non-deleted identity with the given ID exists for this user.
   * @throws {IdentityAlreadyExistsException} When another active identity of the same type already holds the
   *   supplied value or platform ID.
   */
  async update(id: string, userId: string, dto: UpdateIdentityRequestDto) {
    const identity = await this.findOwnedOrFail(id, userId);

    if (!dto.publicValue && !dto.platformId) {
      return this.toMaskedResponse(identity);
    }

    const orConditions: Prisma.IdentityWhereInput[] = [];
    let updateData: Prisma.IdentityUpdateInput = {};

    if (dto.publicValue) {
      const publicValueData = await this.encryption.processPublicValue(
        dto.publicValue,
        identity.type,
      );
      orConditions.push({ publicValueHash: publicValueData.publicValueHash });
      updateData = { ...updateData, ...publicValueData };
    }

    if (dto.platformId) {
      const platformIdData = await this.encryption.processPlatformId(
        dto.platformId,
      );
      orConditions.push({ platformIdHash: platformIdData.platformIdHash });
      updateData = { ...updateData, ...platformIdData };
    }

    // Mutating publicValue or platformId invalidates prior verification proof.
    updateData = {
      ...updateData,
      isVerified: false,
      verifiedAt: null,
    };

    let updated: Identity;
    try {
      updated = await this.prisma.$transaction(async (tx) => {
        if (orConditions.length > 0) {
          const duplicate = await tx.identity.findFirst({
            where: {
              type: identity.type,
              id: { not: id },
              OR: orConditions,
            },
          });
          if (duplicate) {
            if (this.isActivelyOwned(duplicate)) {
              this.logger.warn('Identity update failed: duplicate found', {
                identityId: id,
                userId,
                identityType: identity.type,
                duplicateId: duplicate.id,
                step: 'duplicate_check',
              });
              throw new IdentityAlreadyExistsException();
            }
            this.logger.warn(
              'Soft deleting and mangling hash for unverified duplicate identity during update',
              {
                identityId: duplicate.id,
                previousUserId: duplicate.userId,
                newUserId: userId,
                step: 'duplicate_check',
              },
            );
            const mangledPublicHash = createHash('sha256')
              .update(
                Buffer.concat([
                  duplicate.publicValueHash,
                  Buffer.from(duplicate.id),
                ]),
              )
              .digest();

            const mangledPlatformHash = duplicate.platformIdHash
              ? createHash('sha256')
                  .update(
                    Buffer.concat([
                      duplicate.platformIdHash,
                      Buffer.from(duplicate.id),
                    ]),
                  )
                  .digest()
              : undefined;

            await tx.identity.update({
              where: { id: duplicate.id },
              data: {
                deletedAt: DateUtil.now(),
                userId: null, // Unbind the user
                publicValueHash: mangledPublicHash,
                ...(mangledPlatformHash && {
                  platformIdHash: mangledPlatformHash,
                }),
              },
            });
          }
        }

        return await tx.identity.update({
          where: { id },
          data: updateData,
        });
      });
    } catch (error) {
      this.logger.error('Failed to update identity', {
        identityId: id,
        userId,
        step: 'persist_update',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.IDENTITY_UPDATED,
      userId,
      resourceId: updated.id,
      metadata: {
        identityType: updated.type,
        maskedValue: updated.publicValueMasked,
      },
    });

    this.logger.event(LOG_EVENT.IDENTITY_UPDATED, {
      identityId: updated.id,
      userId,
    });
    return this.toMaskedResponse(updated);
  }

  /**
   * Soft-deletes an identity by stamping `deletedAt`, clearing verification state
   * (`isVerified = false`, `verifiedAt = null`), and setting `userId` to null.
   *
   * Nulling `userId` means the identity becomes reclaimable by any user who presents
   * the same public value in the future, preventing permanent orphaning of hashed records
   * while preserving historical likes and audit trails. Resetting verification ensures
   * any future claimant must independently re-verify ownership.
   *
   * @param id     - ULID of the identity to delete.
   * @param userId - ULID of the user who must own it.
   * @throws {NotFoundException} When no non-deleted identity with the given ID exists for this user.
   */
  async delete(id: string, userId: string) {
    const identity = await this.findOwnedOrFail(id, userId);
    try {
      await this.prisma.identity.update({
        where: { id },
        data: {
          deletedAt: DateUtil.now(),
          userId: null,
          isVerified: false,
          verifiedAt: null,
        },
      });
    } catch (error) {
      this.logger.error('Failed to delete identity', {
        identityId: id,
        userId,
        step: 'persist_delete',
        err: serializeError(error),
      });
      throw error;
    }
    this.emitAuditLog({
      actionType: AuditActionType.IDENTITY_DELETED,
      userId,
      resourceId: id,
      metadata: {
        identityType: identity.type,
        maskedValue: identity.publicValueMasked,
      },
    });

    this.logger.event(LOG_EVENT.IDENTITY_DELETED, {
      identityId: id,
      userId,
    });

    this.eventEmitter.emit(
      IDENTITY_REMOVED_EVENT,
      new IdentityRemovedEvent(
        userId,
        identity.type,
        identity.publicValueMasked ?? '',
      ),
    );
  }

  /**
   * Atomically claims or creates a fully-verified identity for a user, used by OAuth flows.
   *
   * Looks up an existing identity by type + public value hash. If found and unowned (or
   * already owned by this user), it is updated with the new crypto data and marked verified.
   * If no record exists, a new verified identity is created. In both cases an
   * `IDENTITY_CLAIMED` Pub/Sub event is published (fire-and-forget) to trigger async
   * match resolution, and an `IDENTITY_VERIFIED` audit log is emitted.
   *
   * @param type        - Category of the identity (e.g. `INSTAGRAM`, `PHONE`).
   * @param publicValue - Plaintext value returned by the OAuth provider.
   * @param platformId  - Provider-issued numeric ID (stable across handle changes).
   * @param userId      - ULID of the user claiming the identity.
   * @returns The claimed or created identity in masked form.
   * @throws {ConflictException} When the identity already belongs to a different user.
   */
  async claimOrCreateIdentity(
    type: IdentityType,
    publicValue: string,
    platformId: string | undefined,
    userId: string,
  ) {
    const publicValueData = await this.encryption.processPublicValue(
      publicValue,
      type,
    );
    let platformIdData: Partial<
      Awaited<ReturnType<IdentityCryptoService['processPlatformId']>>
    > = {};

    if (platformId) {
      platformIdData = await this.encryption.processPlatformId(platformId);
    }

    let identity: Identity;
    try {
      identity = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.identity.findFirst({
          where: {
            type,
            publicValueHash: publicValueData.publicValueHash,
          },
        });

        if (existing) {
          this.checkAndLogReassignment(existing, userId, 'claim');

          return await tx.identity.update({
            where: { id: existing.id },
            data: {
              userId,
              isVerified: true,
              verifiedAt: DateUtil.now(),
              deletedAt: null,
              ...publicValueData,
              ...platformIdData,
            },
          });
        }

        return await tx.identity.create({
          data: {
            type,
            userId,
            isVerified: true,
            verifiedAt: DateUtil.now(),
            ...publicValueData,
            ...platformIdData,
          },
        });
      });
    } catch (error) {
      this.logger.error('Failed to claim or create identity', {
        userId,
        identityType: type,
        step: 'persist_claim',
        err: serializeError(error),
      });
      throw error;
    }

    this.publishIdentityClaimedEvent(userId);

    this.emitAuditLog({
      actionType: AuditActionType.IDENTITY_VERIFIED,
      userId: userId,
      resourceId: identity.id,
      metadata: {
        identityType: identity.type,
        maskedValue: identity.publicValueMasked,
        publicValueHash: CryptoUtils.toHex(identity.publicValueHash),
      },
    });

    this.logger.event(LOG_EVENT.IDENTITY_CLAIMED, {
      identityId: identity.id,
      userId,
    });
    return this.toMaskedResponse(identity);
  }

  /**
   * Resolves an identity by its raw public value, scoped to a specific user.
   *
   * Hashes the incoming plaintext to produce the lookup key, then decrypts the stored
   * ciphertext to return the original value. Useful for clients that know the contact
   * value (e.g. from a local contacts scan) but need the internal identity ID.
   *
   * @param userId - ULID of the user who must own the identity.
   * @param dto    - Identity type and raw public value to look up.
   * @returns The complete identity record with decrypted `publicValue` and `platformId`.
   * @throws {NotFoundException} When no identity matching the type + value exists for this user.
   */
  async findByPublicValue(userId: string, dto: LookupIdentityRequestDto) {
    const { publicValueHash } = await this.encryption.processPublicValue(
      dto.publicValue,
      dto.type,
    );

    const identity = await this.prisma.identity.findFirst({
      where: { type: dto.type, publicValueHash, userId, deletedAt: null },
    });

    if (!identity) {
      this.logger.warn('Find by public value failed: identity not found', {
        identityType: dto.type,
        userId,
        step: 'lookup',
      });
      throw new IdentityNotFoundException();
    }

    const publicValue = await this.encryption.decryptPublicValue({
      publicValueCiphertext: identity.publicValueCiphertext,
      publicValueIv: identity.publicValueIv,
      publicValueTag: identity.publicValueTag,
      publicValueWrappedKey: identity.publicValueWrappedKey,
      publicValueKeyId: identity.publicValueKeyId,
    });

    let platformId: string | null = null;
    if (
      identity.platformIdCiphertext &&
      identity.platformIdIv &&
      identity.platformIdTag &&
      identity.platformIdWrappedKey &&
      identity.platformIdKeyId
    ) {
      platformId = await this.encryption.decryptPlatformId({
        platformIdCiphertext: identity.platformIdCiphertext,
        platformIdIv: identity.platformIdIv,
        platformIdTag: identity.platformIdTag,
        platformIdWrappedKey: identity.platformIdWrappedKey,
        platformIdKeyId: identity.platformIdKeyId,
      });
    }

    return {
      ...this.toMaskedResponse(identity),
      publicValue,
      platformId,
    };
  }

  // ----- Private helpers -----

  /**
   * Publishes an IDENTITY_CLAIMED event to Pub/Sub to trigger async match resolution
   * for the newly claiming user. The publish is fire-and-forget — Pub/Sub provides
   * the durability and retry guarantees, so we only log on failure.
   */
  private publishIdentityClaimedEvent(userId: string): void {
    this.pubSubPublisher
      .publish(PubSubTopic.IDENTITY_WORKFLOWS, PubSubEvent.IDENTITY_CLAIMED, {
        userId,
      })
      .catch((err: Error) => {
        this.logger.error('Failed to publish IDENTITY_CLAIMED event', {
          userId,
          step: 'publish_event',
          err: serializeError(err),
        });
      });
  }

  /**
   * Decrypts an identity's inline encryption payload without executing an extra
   * PostgreSQL query. Used by hot-path list endpoints (`LikesService.findAllForUser`)
   * that already project `publicValue*` columns via `LIKE_SELECT`.
   *
   * @param data - Inline encrypted public value columns selected from Identity.
   * @returns The decrypted plaintext public value string.
   */
  async decryptPublicValueFromRecord(data: {
    publicValueCiphertext: Uint8Array;
    publicValueIv: Uint8Array;
    publicValueTag: Uint8Array;
    publicValueWrappedKey: Uint8Array;
    publicValueKeyId: string;
  }): Promise<string> {
    return this.encryption.decryptPublicValue(data);
  }

  /**
   * Decrypts and returns the plaintext `publicValue` for a given identity by ID.
   *
   * Called by the LikesService to attach the decrypted identity value to like responses
   * without going through the full identity ownership check (likes already enforce scope).
   *
   * @param identityId - ULID of the identity to decrypt.
   * @returns The decrypted plaintext public value string.
   * @throws {NotFoundException} When no identity with the given ID exists in the database.
   */
  async getDecryptedPublicValue(identityId: string): Promise<string> {
    const identity = await this.prisma.identity.findUnique({
      where: { id: identityId },
      // Select only the 5 fields needed for decryption — nothing else.
      select: {
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
      },
    });

    if (!identity) {
      this.logger.warn(
        'Get decrypted public value failed: identity not found',
        {
          identityId,
          step: 'decrypt',
        },
      );
      throw new IdentityNotFoundException();
    }

    return this.encryption.decryptPublicValue({
      publicValueCiphertext: identity.publicValueCiphertext,
      publicValueIv: identity.publicValueIv,
      publicValueTag: identity.publicValueTag,
      publicValueWrappedKey: identity.publicValueWrappedKey,
      publicValueKeyId: identity.publicValueKeyId,
    });
  }

  /**
   * Fetches an identity by ID, scoped to the given user, and throws if not found.
   *
   * Centralises the ownership + existence check used by `findOne`, `findOneComplete`,
   * `update`, and `delete` to avoid repeating the same Prisma query.
   *
   * @param id     - ULID of the identity.
   * @param userId - ULID of the user who must own it.
   * @throws {IdentityNotFoundException} When no non-deleted identity with the given ID exists for this user.
   */
  private async findOwnedOrFail(id: string, userId: string) {
    const identity = await this.prisma.identity.findFirst({
      where: { id, userId, deletedAt: null },
    });
    if (!identity) {
      this.logger.warn('Identity not found or already deleted', {
        identityId: id,
        userId,
        step: 'find_owned',
      });
      throw new IdentityNotFoundException();
    }
    return identity;
  }

  // ----- Country code resolution -----

  /**
   * Resolves the country code from the authenticated sender's own verified PHONE identity.
   *
   * The sender's phone number was registered via Firebase Auth, which guarantees E.164
   * format, so extracting the country code prefix is a structural string operation.
   * Only verified identities are consulted to avoid sourcing a bad prefix from an
   * unconfirmed entry.
   *
   * @param userId - ULID of the authenticated user sending the like.
   * @returns The country code including the leading `+` (e.g. `"+91"`), or `null`
   *   when the user has no verified PHONE identity.
   */
  async getSenderCountryCode(userId: string): Promise<string | null> {
    const phoneIdentity = await this.prisma.identity.findFirst({
      where: {
        userId,
        type: IdentityType.PHONE,
        isVerified: true,
        deletedAt: null,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
      },
    });

    if (!phoneIdentity) {
      return null;
    }

    // Decrypt to recover the stored digit string (e.g. "919876541491").
    // `normalizeIdentityValue` strips the `+` before encryption, so we speculatively
    // prepend it to reconstruct a candidate E.164 string for libphonenumber-js.
    // The library has an authoritative CC database and correctly splits "919876541491"
    // into CC=91 / national="9876541491" — no digit-counting heuristics required.
    const digits = await this.encryption.decryptPublicValue({
      publicValueCiphertext: phoneIdentity.publicValueCiphertext,
      publicValueIv: phoneIdentity.publicValueIv,
      publicValueTag: phoneIdentity.publicValueTag,
      publicValueWrappedKey: phoneIdentity.publicValueWrappedKey,
      publicValueKeyId: phoneIdentity.publicValueKeyId,
    });

    try {
      const parsed = parsePhoneNumberWithError(`+${digits}`);
      return `+${parsed.countryCallingCode}`;
    } catch {
      // The stored value could not be parsed as a valid E.164 number — this should
      // not happen for identities registered via Firebase Auth, but we degrade
      // gracefully rather than throwing.
      return null;
    }
  }

  /**
   * Resolves and decrypts the authenticated user's verified phone number in E.164 format.
   *
   * Used for checkout prefill (e.g. Razorpay/Cashfree) so that the customer does
   * not need to manually enter their phone number on the payment gateway screen.
   *
   * @param userId - ULID of the user.
   * @returns The fully formatted E.164 phone string (e.g. `"+919876543210"`),
   *   or `null` when the user has no verified PHONE identity or parsing fails.
   */
  async getUserPhoneNumber(userId: string): Promise<string | null> {
    const phoneIdentity = await this.prisma.identity.findFirst({
      where: {
        userId,
        type: IdentityType.PHONE,
        isVerified: true,
        deletedAt: null,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
      },
    });

    if (!phoneIdentity) {
      return null;
    }

    try {
      const digits = await this.encryption.decryptPublicValue({
        publicValueCiphertext: phoneIdentity.publicValueCiphertext,
        publicValueIv: phoneIdentity.publicValueIv,
        publicValueTag: phoneIdentity.publicValueTag,
        publicValueWrappedKey: phoneIdentity.publicValueWrappedKey,
        publicValueKeyId: phoneIdentity.publicValueKeyId,
      });

      if (!digits) {
        return null;
      }

      const parsed = parsePhoneNumberWithError(`+${digits}`);
      return parsed.format('E.164');
    } catch (error) {
      this.logger.warn('Failed to resolve or decrypt user phone number', {
        userId,
        step: 'get_user_phone_number',
        error: serializeError(error),
      });
      return null;
    }
  }

  // ----- Private helpers -----

  /**
   * Projects a Prisma `Identity` record (or a narrowed select result) into the safe masked
   * shape returned by most endpoints.
   *
   * Deliberately excludes all ciphertext, IV, tag, wrapped-key, and key-ID fields so they
   * are never accidentally serialised into an HTTP response.
   *
   * The parameter type is a `Pick` of only the fields actually accessed here, so callers
   * that use a narrow `select` clause (e.g. `findAllByUser`) are type-compatible without
   * needing to fetch the full row.
   */
  private toMaskedResponse(
    identity: Pick<
      Identity,
      | 'id'
      | 'type'
      | 'publicValueMasked'
      | 'isVerified'
      | 'verifiedAt'
      | 'createdAt'
      | 'deletedAt'
      | 'userId'
    >,
  ) {
    return {
      id: identity.id,
      type: identity.type,
      publicValueMasked: identity.publicValueMasked,
      isVerified: identity.isVerified,
      verifiedAt: identity.verifiedAt,
      createdAt: identity.createdAt,
      deletedAt: identity.deletedAt,
      userId: identity.userId,
    };
  }
}
