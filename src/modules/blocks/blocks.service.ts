import { Injectable } from '@nestjs/common';
import { AuthCredentialType, MatchStatus, Prisma } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';

import {
  AlreadyBlockedException,
  BlockNotFoundException,
  BlockTargetNotFoundException,
  SelfBlockException,
} from './application/exceptions';
import { CreateBlockDto } from './dto';

/** Internal Prisma result shape used as a typed intermediary before mapping to the response DTO. */
interface BlockWithProfile {
  id: string;
  createdAt: Date;
  blocked: {
    id: string;
    profile: {
      firstName: string | null;
      lastName: string | null;
    } | null;
  } | null;
}

/**
 * Owns the user-blocking domain — creating, retrieving, and soft-deleting block relationships.
 * Uses soft deletes (`deletedAt`) to preserve history while allowing re-blocking the same user.
 */
@Injectable()
export class BlocksService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
  ) {
    super(logger);
  }

  /**
   * Blocks a target user, handling self-block prevention, target existence verification, and re-blocking
   * by reactivating a soft-deleted record rather than creating a duplicate. Emits a `BLOCK_CREATED`
   * audit log on both new and reactivated blocks.
   *
   * @param blockerUserId - ID of the authenticated user initiating the block.
   * @param createBlockDto - Payload containing the ID of the user to block.
   * @returns The mapped block response including the blocked user's profile.
   * @throws {SelfBlockException} When `blockerUserId` equals `blockedUserId` (self-block).
   * @throws {BlockTargetNotFoundException} When the target user does not exist.
   * @throws {AlreadyBlockedException} When an active block for this pair already exists.
   */
  async create(blockerUserId: string, createBlockDto: CreateBlockDto) {
    const { blockedUserId } = createBlockDto;
    const ctx = { blockerUserId, blockedUserId };

    // 1. Prevent self-block
    if (blockerUserId === blockedUserId) {
      this.logger.warn('Block creation failed: cannot block self', {
        ...ctx,
        step: 'validate',
      });
      throw new SelfBlockException();
    }

    // 2. Verify blocked user exists
    const blockedUserExists = await this.prisma.user.findUnique({
      where: { id: blockedUserId },
      select: { id: true },
    });

    if (!blockedUserExists) {
      this.logger.warn('Block creation failed: target user not found', {
        ...ctx,
        step: 'validate',
      });
      throw new BlockTargetNotFoundException();
    }

    // 3. Fetch blocked user's phone hash for anti-evasion persistence
    const blockedUserPhone = await this.prisma.authCredential.findFirst({
      where: {
        userId: blockedUserId,
        type: AuthCredentialType.PHONE,
        deletedAt: null,
      },
      select: { valueHash: true },
    });
    const blockedPhoneHash = blockedUserPhone?.valueHash ?? null;

    // 4. Check for existing block
    const existingBlock = await this.prisma.block.findUnique({
      where: {
        blockerUserId_blockedUserId: {
          blockerUserId,
          blockedUserId,
        },
      },
    });

    if (existingBlock) {
      if (existingBlock.deletedAt === null) {
        this.logger.warn('Block creation failed: already blocked', {
          ...ctx,
          step: 'validate',
        });
        throw new AlreadyBlockedException();
      }

      // Reactivate soft-deleted block and sync any active match to BLOCKED atomically
      let reactivatedBlock;
      try {
        reactivatedBlock = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.block.update({
            where: { id: existingBlock.id },
            data: {
              deletedAt: null,
              createdAt: DateUtil.now(), // Resetting createdAt makes it a "new" block in terms of history/sorting
              ...(blockedPhoneHash && { blockedPhoneHash }),
            },
            select: {
              id: true,
              createdAt: true,
              blocked: {
                select: {
                  id: true,
                  profile: {
                    select: {
                      firstName: true,
                      lastName: true,
                    },
                  },
                },
              },
            },
          });

          await this.markActiveMatchBlocked(tx, blockerUserId, blockedUserId);
          return updated;
        });
      } catch (error) {
        this.logger.error('Failed to reactivate block', {
          ...ctx,
          step: 'persist_reactivate',
          err: serializeError(error),
        });
        throw error;
      }

      this.emitAuditLog({
        actionType: AuditActionType.BLOCK_CREATED,
        userId: blockerUserId,
        resourceId: reactivatedBlock.id,
        metadata: {
          blockedUserId,
          isPhoneBlock: Boolean(blockedPhoneHash),
        },
      });

      this.logger.event(LOG_EVENT.BLOCK_CREATED, {
        ...ctx,
        blockId: reactivatedBlock.id,
      });
      return await this.mapToResponseDto(reactivatedBlock);
    }

    // 5. Create new block and sync any active match to BLOCKED atomically
    let newBlock;
    try {
      newBlock = await this.prisma.$transaction(async (tx) => {
        const created = await tx.block.create({
          data: {
            blockerUserId,
            blockedUserId,
            blockedPhoneHash,
          },
          select: {
            id: true,
            createdAt: true,
            blocked: {
              select: {
                id: true,
                profile: {
                  select: {
                    firstName: true,
                    lastName: true,
                  },
                },
              },
            },
          },
        });

        await this.markActiveMatchBlocked(tx, blockerUserId, blockedUserId);
        return created;
      });
    } catch (error) {
      this.logger.error('Failed to create block', {
        ...ctx,
        step: 'persist_create',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.BLOCK_CREATED,
      userId: blockerUserId,
      resourceId: newBlock.id,
      metadata: {
        blockedUserId,
        isPhoneBlock: Boolean(blockedPhoneHash),
      },
    });

    this.logger.event(LOG_EVENT.BLOCK_CREATED, {
      ...ctx,
      blockId: newBlock.id,
    });
    return await this.mapToResponseDto(newBlock);
  }

  /**
   * Returns all active (non-soft-deleted) blocks placed by the given user, ordered newest first.
   *
   * @param userId - ID of the authenticated user whose block list is being retrieved.
   * @param page  - 1-based page number (defaults to 1).
   * @param limit - Number of records per page; capped at 50 (defaults to 50).
   * @returns An array of mapped block response objects, each including the blocked user's profile.
   */
  async findAllForUser(userId: string, page = 1, limit = 50) {
    const safeLimit = Math.min(50, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;
    const blocks = await this.prisma.block.findMany({
      where: {
        blockerUserId: userId,
        deletedAt: null,
      },
      orderBy: {
        createdAt: 'desc',
      },
      skip,
      take: safeLimit,
      select: {
        id: true,
        createdAt: true,
        blocked: {
          select: {
            id: true,
            profile: {
              select: {
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    return Promise.all(blocks.map((block) => this.mapToResponseDto(block)));
  }

  /**
   * Fetches a single active block by ID, scoped to the caller's `userId` to prevent cross-user record access.
   *
   * @param blockId - ID of the block record to retrieve.
   * @param userId - ID of the authenticated user; used to enforce ownership.
   * @returns The mapped block response including the blocked user's profile.
   * @throws {BlockNotFoundException} When no active block with the given ID exists for this user.
   */
  async findOneForUser(blockId: string, userId: string) {
    const block = await this.prisma.block.findFirst({
      where: {
        id: blockId,
        blockerUserId: userId,
        deletedAt: null,
      },
      select: {
        id: true,
        createdAt: true,
        blocked: {
          select: {
            id: true,
            profile: {
              select: {
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    if (!block) {
      this.logger.warn('Block not found', { blockId, userId, step: 'fetch' });
      throw new BlockNotFoundException();
    }

    return await this.mapToResponseDto(block);
  }

  /**
   * Soft-deletes a block by setting `deletedAt`, preserving history and allowing the user to re-block
   * the same person later. Emits a `BLOCK_DELETED` audit log on success.
   *
   * @param blockId - ID of the block record to remove.
   * @param userId - ID of the authenticated user; enforces ownership before deletion.
   * @throws {BlockNotFoundException} When no active block with the given ID exists or is not owned by `userId`.
   */
  async delete(blockId: string, userId: string) {
    const block = await this.prisma.block.findFirst({
      where: {
        id: blockId,
        blockerUserId: userId,
        deletedAt: null,
      },
      // Select only the fields used after this point.
      select: { id: true, blockedUserId: true, blockedPhoneHash: true },
    });

    if (!block) {
      this.logger.warn('Block not found for deletion', {
        blockId,
        userId,
        step: 'fetch',
      });
      throw new BlockNotFoundException();
    }

    try {
      await this.prisma.block.update({
        where: { id: block.id },
        data: {
          deletedAt: DateUtil.now(),
        },
      });
    } catch (error) {
      this.logger.error('Failed to soft-delete block', {
        blockId,
        userId,
        step: 'persist_delete',
        err: serializeError(error),
      });
      throw error;
    }

    this.logger.event(LOG_EVENT.BLOCK_REMOVED, {
      blockId: block.id,
      blockerUserId: userId,
      blockedUserId: block.blockedUserId,
    });
    this.emitAuditLog({
      actionType: AuditActionType.BLOCK_DELETED,
      userId: userId,
      resourceId: block.id,
      metadata: {
        unblockedUserId: block.blockedUserId,
        isPhoneBlock: Boolean(block.blockedPhoneHash),
      },
    });

    return { success: true };
  }

  /**
   * Bidirectional block check — returns `true` if either user has blocked the other.
   * Intended for use by other modules (e.g., to gate messaging or likes). No side effects.
   *
   * @param userAId - ID of the first user in the pair.
   * @param userBId - ID of the second user in the pair.
   * @returns `true` if an active block exists in either direction, `false` otherwise.
   */
  async isBlocked(userAId: string, userBId: string): Promise<boolean> {
    const block = await this.prisma.block.findFirst({
      where: {
        OR: [
          { blockerUserId: userAId, blockedUserId: userBId },
          { blockerUserId: userBId, blockedUserId: userAId },
        ],
        deletedAt: null,
      },
      select: { id: true },
    });

    return !!block;
  }

  /**
   * Returns all distinct user IDs with whom `userId` has an active bidirectional block.
   * Used by feed/match/chat listing endpoints to exclude blocked relationships consistently.
   *
   * @param userId - ID of the user whose blocked counterparties are queried.
   * @returns Deduplicated array of blocked partner user IDs.
   */
  async getBlockedPartnerIds(
    userId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string[]> {
    const client = tx ?? this.prisma;
    const activeBlocks = await client.block.findMany({
      where: {
        OR: [{ blockerUserId: userId }, { blockedUserId: userId }],
        deletedAt: null,
      },
      select: { blockerUserId: true, blockedUserId: true },
    });

    const partnerIds = new Set<string>();
    for (const block of activeBlocks) {
      const partnerId =
        block.blockerUserId === userId
          ? block.blockedUserId
          : block.blockerUserId;
      if (partnerId) {
        partnerIds.add(partnerId);
      }
    }

    return [...partnerIds];
  }

  /**
   * Transitions any active match between two users to `MatchStatus.BLOCKED` inside the
   * caller's transaction so block creation and match deactivation commit atomically.
   */
  private async markActiveMatchBlocked(
    tx: Prisma.TransactionClient,
    blockerUserId: string,
    blockedUserId: string,
  ): Promise<void> {
    const [userOneId, userTwoId] = [blockerUserId, blockedUserId].sort();
    await tx.match.updateMany({
      where: {
        userOneId,
        userTwoId,
        status: MatchStatus.ACTIVE,
        deletedAt: null,
      },
      data: {
        status: MatchStatus.BLOCKED,
      },
    });
  }

  // Flattens the nested Prisma profile join into the flat BlockedUser shape.
  private async mapToResponseDto(block: BlockWithProfile) {
    const isDeleted = !block.blocked;
    const rawFirst = block.blocked?.profile?.firstName;
    const rawLast = block.blocked?.profile?.lastName;

    const [decryptedFirst, decryptedLast] = await Promise.all([
      rawFirst
        ? this.identityCryptoService.decryptText(
            rawFirst,
            CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
          )
        : Promise.resolve(null),
      rawLast
        ? this.identityCryptoService.decryptText(
            rawLast,
            CRYPTO_AAD.USER_PROFILE_LAST_NAME,
          )
        : Promise.resolve(null),
    ]);

    return {
      id: block.id,
      createdAt: block.createdAt,
      blockedUser: {
        id: block.blocked?.id ?? null,
        firstName: decryptedFirst ?? 'Deleted User',
        lastName: decryptedLast ?? null,
        isDeleted,
      },
    };
  }
}
