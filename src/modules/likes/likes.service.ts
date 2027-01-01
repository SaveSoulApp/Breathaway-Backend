import { Injectable } from '@nestjs/common';
import { IdentityType, LikeStatus, MatchStatus, Prisma } from '@prisma/client';

import { SortOrder } from '@common/enums';
import { DateUtil, dayjs } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { isE164Phone } from '@common/utils/identity.utils';
import { buildMaskedIdentityHint } from '@common/utils/identity-hint.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { CryptoUtils } from '@core/crypto/crypto.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { runInTransactionWithPostCommit } from '@infrastructure/database/transaction.utils';
import { AuditActionType } from '@modules/audit/dto';
import { BlocksService } from '@modules/blocks/blocks.service';
import { CreditsService } from '@modules/credits/credits.service';
import { IdentitiesService } from '@modules/identities/identities.service';
import { MatchResolverService } from '@modules/match-resolver/match-resolver.service';

import {
  AlreadyLikedException,
  AlreadyMatchedException,
  IdentityNotFoundException,
  InsufficientCreditsException,
  InvalidLikeStateException,
  InvalidMaskedHintException,
  LikeBlockedException,
  LikeNotFoundException,
  MissingTargetIdentityException,
  SelfLikeException,
} from './application/exceptions';
import { LikesConfig } from './config/likes.config';
import {
  CreateLikeRequestDto,
  LikeListQueryDto,
  UpdateLikeLabelRequestDto,
} from './dto';
import {
  LIKE_SENT_EVENT,
  LIKE_WITHDRAWN_EVENT,
  LikeSentEvent,
  LikeWithdrawnEvent,
} from './events';
import {
  buildActiveLikeFilter,
  CreateLikeResult,
  LIKE_SELECT,
  RawLike,
} from './likes.types';

/**
 * Manages the full lifecycle of a like — creation, retrieval, label annotation, and soft-deletion.
 *
 * A like represents one user's expressed intent to connect with another person's identity.
 * This service coordinates identity resolution (via IdentityCryptoService and IdentitiesService),
 * duplicate prevention, match resolution (via MatchResolverService),
 * and audit logging for every state-changing operation.
 *
 * Likes created by this service have no expiry by default (`expiresAt = null`), meaning
 * they remain valid indefinitely until explicitly withdrawn or deleted. The `expiresAt`
 * column is preserved in the schema for future use cases that may require time-limited likes.
 */
@Injectable()
export class LikesService extends BaseService {
  private static readonly DECRYPT_BATCH_CONCURRENCY = 10;
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly identitiesService: IdentitiesService,
    private readonly matchResolverService: MatchResolverService,
    private readonly creditsService: CreditsService,
    private readonly blocksService: BlocksService,
  ) {
    super(logger);
  }

  /**
   * Evaluates if a like can be successfully created without actually creating it or consuming credits.
   * Throws the corresponding domain exceptions if validation fails.
   */
  async canCreate(
    userId: string,
    dto: CreateLikeRequestDto,
  ): Promise<{ canCreate: boolean }> {
    const ctx = { userId, targetIdentityId: dto.targetIdentityId };
    this.logger.debug('Like can-create check started', {
      ...ctx,
      step: 'init',
    });

    await this.resolveMaskedIdentityHint(userId, dto);

    let targetIdentityId = dto.targetIdentityId;

    if (!targetIdentityId && dto.targetIdentity) {
      const { type, publicValue } = dto.targetIdentity;
      const resolvedPublicValue =
        type === IdentityType.PHONE
          ? await this.resolvePhoneWithCountryCode(publicValue, userId)
          : publicValue;
      const publicValueData =
        await this.identityCryptoService.processPublicValue(
          resolvedPublicValue,
          type,
        );

      const existing = await this.prisma.identity.findUnique({
        where: {
          type_publicValueHash: {
            type,
            publicValueHash: publicValueData.publicValueHash,
          },
        },
      });

      if (!existing) {
        // Identity doesn't exist in our DB yet -> can't be already liked or matched.
        return { canCreate: true };
      }
      targetIdentityId = existing.id;
    }

    if (!targetIdentityId) {
      throw new MissingTargetIdentityException();
    }

    const targetIdentity = await this.prisma.identity.findUnique({
      where: { id: targetIdentityId },
    });

    if (!targetIdentity) {
      throw new IdentityNotFoundException();
    }

    if (targetIdentity.userId === userId) {
      throw new SelfLikeException();
    }

    if (dto.targetIdentityId) {
      const priorLike = await this.prisma.like.findUnique({
        where: {
          senderUserId_targetIdentityId: {
            senderUserId: userId,
            targetIdentityId,
          },
        },
        select: { id: true },
      });
      if (!priorLike) {
        throw new IdentityNotFoundException();
      }
    }

    if (
      targetIdentity.userId &&
      (await this.blocksService.isBlocked(userId, targetIdentity.userId))
    ) {
      throw new LikeBlockedException();
    }

    const existingLike = await this.prisma.like.findFirst({
      where: {
        senderUserId: userId,
        targetIdentityId,
        deletedAt: null,
        // Only a live, non-expired PENDING like blocks re-liking.
        // WITHDRAWN (initiator of an unmatch), VOIDED (other party), and
        // DELETED (soft-deleted likes) are terminal or inactive states that
        // must allow a fresh like — the upsert path in create() will update
        // those rows rather than inserting a new one.
        // MATCHED is implicitly blocked by the AlreadyMatchedException guard below.
        // An expired PENDING like (expiresAt in the past) is also treated as
        // inactive — the upsert path will reactivate it with a fresh expiresAt.
        status: LikeStatus.PENDING,
        ...buildActiveLikeFilter(),
      },
    });

    if (existingLike) {
      throw new AlreadyLikedException();
    }

    if (targetIdentity.userId) {
      const [userOneId, userTwoId] = [userId, targetIdentity.userId].sort();
      const existingMatch = await this.prisma.match.findUnique({
        where: { userOneId_userTwoId: { userOneId, userTwoId } },
      });

      if (existingMatch && existingMatch.status === MatchStatus.ACTIVE) {
        throw new AlreadyMatchedException();
      }
    }

    return { canCreate: true };
  }

  /**
   * Records a new like from the authenticated user toward a target identity.
   *
   * When only raw identity data is supplied (`dto.targetIdentity`), the service either
   * resolves an existing identity by its hashed public value or creates a new unresolved
   * one. Only a live, non-expired `PENDING` like blocks creation; prior `WITHDRAWN`,
   * `VOIDED`, `DELETED`, or expired `PENDING` rows are resurrected in place due to the
   * `[senderUserId, targetIdentityId]` unique constraint. Match resolution runs synchronously
   * by default (failures are logged without rolling back the like or credit deduction),
   * or asynchronously when `isAsync` is `true`.
   *
   * Likes default to no expiry (`expiresAt = null`) unless `dto.expiryDays` is set, in
   * which case `timezone` computes end-of-day in the caller's local calendar.
   *
   * @param userId - ULID of the authenticated user sending the like.
   * @param dto - Payload containing target identity reference, intent, and optional label/expiry.
   * @param timezone - Optional IANA timezone used with `dto.expiryDays` to anchor end-of-day expiry.
   * @param isAsync - When `true`, match resolution runs in the background; defaults to `false` (synchronous).
   * @returns The created or resurrected like with decrypted `publicValue` and match resolution info.
   * @throws {InsufficientCreditsException} When the sender lacks credits to create a like.
   * @throws {MissingTargetIdentityException} When neither `targetIdentityId` nor `targetIdentity` is supplied.
   * @throws {IdentityNotFoundException} When the resolved `targetIdentityId` does not exist.
   * @throws {SelfLikeException} When the target identity belongs to the sender.
   * @throws {AlreadyLikedException} When a live, non-expired `PENDING` like already exists.
   * @throws {AlreadyMatchedException} When an `ACTIVE` match already exists with the target user.
   */
  async create(
    userId: string,
    dto: CreateLikeRequestDto,
    timezone?: string,
    isAsync = false,
  ): Promise<CreateLikeResult> {
    const ctx = { userId, targetIdentityId: dto.targetIdentityId };
    this.logger.log('Like creation started', { ...ctx, step: 'init' });

    // Step 1: Credit check
    // Validate and construct masked identity hint before mutating state
    const resolvedHint = await this.resolveMaskedIdentityHint(userId, dto);
    const notifyRecipientAnonymously = dto.notifyRecipientAnonymously ?? true;

    const hasSufficient = await this.creditsService.hasSufficientCredits(
      userId,
      LikesConfig.CREDITS_PER_LIKE,
    );

    if (!hasSufficient) {
      this.emitAuditLog({
        actionType: AuditActionType.USAGE_DENIED,
        userId,
        metadata: {
          reason: 'Insufficient credits for like',
          requiredAmount: LikesConfig.CREDITS_PER_LIKE,
        },
      });
      this.logger.warn('Like creation failed: insufficient credits', {
        ...ctx,
        step: 'credit_check',
        requiredAmount: LikesConfig.CREDITS_PER_LIKE,
      });
      throw new InsufficientCreditsException();
    }

    this.logger.debug('Credit check passed', {
      ...ctx,
      step: 'credit_check',
      requiredAmount: LikesConfig.CREDITS_PER_LIKE,
    });

    // Step 2: Identity resolution
    let targetIdentityId = dto.targetIdentityId;

    if (!targetIdentityId && dto.targetIdentity) {
      const { type, publicValue, platformId } = dto.targetIdentity;

      // Normalise phone numbers to E.164 before hashing/encrypting so that a number
      // submitted without a country code resolves to the same identity row as the
      // same number submitted with a country code.
      const resolvedPublicValue =
        type === IdentityType.PHONE
          ? await this.resolvePhoneWithCountryCode(publicValue, userId)
          : publicValue;

      const publicValueData =
        await this.identityCryptoService.processPublicValue(
          resolvedPublicValue,
          type,
        );

      this.logger.debug('Public value hashed, looking up existing identity', {
        ...ctx,
        step: 'identity_resolution',
        identityType: type,
      });

      const existing = await this.prisma.identity.findUnique({
        where: {
          type_publicValueHash: {
            type,
            publicValueHash: publicValueData.publicValueHash,
          },
        },
      });

      if (existing) {
        targetIdentityId = existing.id;
        this.logger.debug('Resolved to existing identity', {
          ...ctx,
          step: 'identity_resolution',
          resolvedIdentityId: existing.id,
        });
      } else {
        // Create new unresolved identity
        let platformIdData = {};
        if (platformId) {
          platformIdData =
            await this.identityCryptoService.processPlatformId(platformId);
        }

        const newIdentity = await this.prisma.identity.create({
          data: {
            type,
            isVerified: false,
            userId: null,
            ...publicValueData,
            ...platformIdData,
          },
        });
        targetIdentityId = newIdentity.id;
        this.logger.event(LOG_EVENT.IDENTITY_CREATED, {
          ...ctx,
          step: 'identity_resolution',
          newIdentityId: newIdentity.id,
          identityType: type,
        });
      }
    }

    if (!targetIdentityId) {
      this.logger.warn('Like creation failed: missing target identity', {
        ...ctx,
        step: 'identity_resolution',
      });
      throw new MissingTargetIdentityException();
    }

    // Step 3: Target identity validation
    const targetIdentity = await this.prisma.identity.findUnique({
      where: { id: targetIdentityId },
    });

    if (!targetIdentity) {
      this.logger.warn('Like creation failed: target identity not found', {
        ...ctx,
        step: 'identity_validation',
        targetIdentityId,
      });
      throw new IdentityNotFoundException();
    }

    if (targetIdentity.userId === userId) {
      this.logger.warn('Like creation failed: cannot like self', {
        ...ctx,
        step: 'identity_validation',
        targetIdentityId,
      });
      throw new SelfLikeException();
    }

    // Prevent arbitrary targetIdentityId probing/enumeration (H-10): direct ID submission
    // is permitted only when the caller already owns a prior Like targeting that identity.
    if (dto.targetIdentityId) {
      const priorLike = await this.prisma.like.findUnique({
        where: {
          senderUserId_targetIdentityId: {
            senderUserId: userId,
            targetIdentityId,
          },
        },
        select: { id: true },
      });
      if (!priorLike) {
        this.logger.warn(
          'Like creation failed: targetIdentityId has no prior caller like',
          {
            ...ctx,
            step: 'identity_ownership_validation',
            targetIdentityId,
          },
        );
        throw new IdentityNotFoundException();
      }
    }

    if (
      targetIdentity.userId &&
      (await this.blocksService.isBlocked(userId, targetIdentity.userId))
    ) {
      this.logger.warn('Like creation failed: active block exists', {
        ...ctx,
        step: 'block_validation',
        targetIdentityId,
      });
      throw new LikeBlockedException();
    }

    this.logger.debug('Target identity validated', {
      ...ctx,
      step: 'identity_validation',
      targetIdentityId,
    });

    // Step 4: Duplicate check — only a live, non-expired PENDING like is a hard block.
    const existingPendingLike = await this.prisma.like.findFirst({
      where: {
        senderUserId: userId,
        targetIdentityId,
        deletedAt: null,
        // Only a live, non-expired PENDING like blocks re-liking.
        // WITHDRAWN (initiator of an unmatch) and VOIDED (other party) are
        // terminal system-set states that must allow a fresh like — the upsert
        // path below will update those rows rather than inserting a new one.
        // MATCHED is implicitly blocked by the AlreadyMatchedException guard above.
        // An expired PENDING like (expiresAt in the past) is treated as
        // inactive — the upsert path will reactivate it with the new values.
        status: LikeStatus.PENDING,
        ...buildActiveLikeFilter(),
      },
    });

    if (existingPendingLike) {
      this.logger.warn('Like creation failed: already liked', {
        ...ctx,
        step: 'duplicate_check',
        targetIdentityId,
        existingLikeId: existingPendingLike.id,
      });
      throw new AlreadyLikedException();
    }

    // Step 4.5: Detect an existing WITHDRAWN, VOIDED, DELETED, or expired PENDING
    // row for the same pair. The @@unique([senderUserId, targetIdentityId]) constraint
    // means we cannot INSERT a new row — we must UPDATE the existing one back to
    // PENDING instead.
    const reusableLike = await this.prisma.like.findFirst({
      where: {
        senderUserId: userId,
        targetIdentityId,
        OR: [
          {
            status: {
              in: [LikeStatus.WITHDRAWN, LikeStatus.VOIDED, LikeStatus.DELETED],
            },
          },
          { deletedAt: { not: null } },
          // An expired PENDING like is also reusable — it is no longer active
          // but the unique constraint still exists, so we must upsert it.
          {
            status: LikeStatus.PENDING,
            expiresAt: { not: null, lte: new Date() },
          },
        ],
      },
      select: { id: true, status: true },
    });

    this.logger.debug('Duplicate and reusable-like check passed', {
      ...ctx,
      step: 'duplicate_check',
      targetIdentityId,
      willUpsert: reusableLike !== null,
      reusableLikeId: reusableLike?.id ?? null,
    });

    // Step 4.6: Active Match Check
    if (targetIdentity.userId) {
      const [userOneId, userTwoId] = [userId, targetIdentity.userId].sort();
      const existingMatch = await this.prisma.match.findUnique({
        where: { userOneId_userTwoId: { userOneId, userTwoId } },
      });

      if (existingMatch && existingMatch.status === MatchStatus.ACTIVE) {
        this.logger.warn('Like creation failed: active match already exists', {
          ...ctx,
          step: 'match_check',
          targetUserId: targetIdentity.userId,
          existingMatchId: existingMatch.id,
        });
        throw new AlreadyMatchedException();
      }

      this.logger.debug('Match check passed', {
        ...ctx,
        step: 'match_check',
        targetUserId: targetIdentity.userId,
      });
    }

    // Step 5: Persist like + deduct credits atomically.
    // Two paths:
    //   a) Upsert — an existing WITHDRAWN/VOIDED row is updated back to PENDING
    //      with a refreshed intent and label. The row ID is preserved so any
    //      existing references (audit history, match links) remain intact.
    //   b) Insert — no prior row exists, create a new one.
    //
    // expiresAt is derived from dto.expiryDays when it is a positive integer.
    // If the caller omits the field or passes null, the like is permanent
    // (expiresAt = null) and remains valid until explicitly withdrawn or deleted.
    let expiresAt: Date | null = null;
    if (dto.expiryDays) {
      if (timezone) {
        expiresAt = dayjs
          .tz(DateUtil.now(), timezone)
          .add(dto.expiryDays, 'day')
          .endOf('day')
          .toDate();
      } else {
        expiresAt = DateUtil.now();
        expiresAt.setDate(expiresAt.getDate() + dto.expiryDays);
      }
    }

    let like: CreateLikeResult;

    const normalizedLabel =
      dto.label !== null &&
      dto.label !== undefined &&
      dto.label.trim().length > 0
        ? dto.label.trim()
        : null;

    const encryptedLabel = normalizedLabel
      ? await this.identityCryptoService.encryptText(
          normalizedLabel,
          CRYPTO_AAD.LIKE_LABEL,
        )
      : null;

    try {
      like = await runInTransactionWithPostCommit(this.prisma, async (tx) => {
        let persistedLike: CreateLikeResult;

        if (reusableLike) {
          // Path a: update the existing WITHDRAWN/VOIDED/DELETED row.
          persistedLike = await tx.like.update({
            where: { id: reusableLike.id },
            data: {
              intent: dto.intent,
              status: LikeStatus.PENDING,
              label: encryptedLabel,
              notifyRecipientAnonymously,
              senderHintIdentityId: resolvedHint.senderHintIdentityId,
              senderMaskedHint: resolvedHint.senderMaskedHint,
              expiresAt,
              deletedAt: null,
            },
            select: {
              ...LIKE_SELECT,
              senderUserId: true,
              targetIdentityId: true,
              targetIdentity: {
                select: {
                  ...LIKE_SELECT.targetIdentity.select,
                  userId: true,
                  isVerified: true,
                },
              },
            },
          });

          this.logger.debug('Existing like row upserted to PENDING', {
            ...ctx,
            step: 'persist_like',
            likeId: persistedLike.id,
            targetIdentityId,
            previousStatus: reusableLike.status,
          });
        } else {
          // Path b: no prior row — insert fresh.
          persistedLike = await tx.like.create({
            data: {
              senderUserId: userId,
              targetIdentityId,
              intent: dto.intent,
              status: LikeStatus.PENDING,
              label: encryptedLabel,
              notifyRecipientAnonymously,
              senderHintIdentityId: resolvedHint.senderHintIdentityId,
              senderMaskedHint: resolvedHint.senderMaskedHint,
              expiresAt,
            },
            select: {
              ...LIKE_SELECT,
              senderUserId: true,
              targetIdentityId: true,
              targetIdentity: {
                select: {
                  ...LIKE_SELECT.targetIdentity.select,
                  userId: true,
                  isVerified: true,
                },
              },
            },
          });

          this.logger.debug('Like record persisted within transaction', {
            ...ctx,
            step: 'persist_like',
            likeId: persistedLike.id,
            targetIdentityId,
          });
        }

        await this.creditsService.consumeCredits(
          {
            userId,
            amount: LikesConfig.CREDITS_PER_LIKE,
            referenceId: persistedLike.id,
          },
          tx,
        );

        this.logger.debug('Credits deducted within transaction', {
          ...ctx,
          step: 'deduct_credits',
          likeId: persistedLike.id,
          creditsConsumed: LikesConfig.CREDITS_PER_LIKE,
        });

        return persistedLike;
      });
    } catch (err) {
      this.logger.error('Like creation transaction failed', {
        ...ctx,
        step: 'persist_and_deduct',
        targetIdentityId,
        err: serializeError(err),
      });
      throw err;
    }

    // Step 6: Match resolution
    let matchId: string | null = null;
    let finalStatus = like.status;
    if (isAsync) {
      this.matchResolverService.resolveFromLike(like).catch((err) => {
        this.logger.error('Match resolution failed after like creation', {
          ...ctx,
          step: 'match_resolution',
          likeId: like.id,
          err: serializeError(err),
        });
      });

      this.logger.debug('Match resolution triggered asynchronously', {
        ...ctx,
        step: 'match_resolution',
        likeId: like.id,
      });
    } else {
      try {
        const match = await this.matchResolverService.resolveFromLike(like);
        if (match) {
          finalStatus = LikeStatus.MATCHED;
          matchId = match.id;
        }
        this.logger.debug('Match resolution executed synchronously', {
          ...ctx,
          step: 'match_resolution',
          likeId: like.id,
          matched: match !== null,
          matchId,
        });
      } catch (err) {
        this.logger.error('Match resolution failed after like creation', {
          ...ctx,
          step: 'match_resolution',
          likeId: like.id,
          err: serializeError(err),
        });
      }
    }

    this.emitAuditLog({
      actionType: AuditActionType.LIKE_CREATED,
      userId: userId,
      resourceId: like.id,
      metadata: {
        targetIdentityId: targetIdentity.id,
        targetIdentityType: targetIdentity.type,
        maskedValue: targetIdentity.publicValueMasked,
        publicValueHash: CryptoUtils.toHex(targetIdentity.publicValueHash),
        notifyRecipientAnonymously,
        hasMaskedIdentityHint: resolvedHint.senderMaskedHint !== null,
        ...(resolvedHint.senderMaskedHint
          ? {
              hintIdentityType: resolvedHint.hintIdentityType,
              hintRevealedCount: resolvedHint.hintRevealedCount,
              senderMaskedHint: resolvedHint.senderMaskedHint,
            }
          : {}),
      },
    });

    this.logger.event(LOG_EVENT.LIKE_CREATED, {
      ...ctx,
      likeId: like.id,
      targetIdentityId: targetIdentity.id,
      notifyRecipientAnonymously,
      hasMaskedIdentityHint: resolvedHint.senderMaskedHint !== null,
    });

    this.eventEmitter.emit(
      LIKE_SENT_EVENT,
      new LikeSentEvent(
        userId,
        targetIdentity.publicValueMasked ?? '',
        normalizedLabel,
        dto.intent,
        like.expiresAt,
        targetIdentity.id,
        like.id,
        matchId !== null,
        notifyRecipientAnonymously,
        resolvedHint.senderMaskedHint,
        resolvedHint.hintIdentityType ?? null,
      ),
    );

    return this.attachPublicValue(like, matchId, finalStatus);
  }

  /**
   * Returns a paginated, optionally filtered list of likes sent by the given user.
   *
   * Runs a count and a data query in parallel to minimise latency. Each row has its
   * target identity `publicValue` decrypted before being returned, so this method
   * performs one decryption call per row — avoid large `limit` values in hot paths.
   *
   * @param userId - UUID of the user whose likes are being listed.
   * @param query  - Pagination parameters (`page`, `limit`), optional `intent`, `status`,
   *                 and `targetIdentityType` filters, and `sortOrder` (defaults to DESC).
   * @returns A paginated envelope containing the like rows and cursor metadata.
   */
  async findAllForUser(userId: string, query: LikeListQueryDto) {
    const {
      page = 1,
      limit = 20,
      intent,
      status,
      targetIdentityType,
      sortOrder = SortOrder.DESC,
    } = query;
    const safeLimit = Math.min(100, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;
    const ctx = { userId, page: safePage, limit: safeLimit };

    this.logger.debug('Fetching likes for user', {
      ...ctx,
      intent,
      status,
      targetIdentityType,
      sortOrder,
    });

    const where: Prisma.LikeWhereInput = {
      senderUserId: userId,
    };

    if (intent) {
      where.intent = intent;
    }

    if (status) {
      where.status = status;
    }

    if (targetIdentityType) {
      where.targetIdentity = { type: targetIdentityType };
    }

    const [total, rows] = await Promise.all([
      this.prisma.like.count({ where }),
      this.prisma.like.findMany({
        where,
        orderBy: { createdAt: sortOrder },
        skip,
        take: safeLimit,
        select: LIKE_SELECT,
      }),
    ]);

    this.logger.debug('Likes query completed', {
      ...ctx,
      total,
      returnedCount: rows.length,
    });

    const totalPages = Math.ceil(total / safeLimit);
    const data = await this.attachPublicValuesBatch(rows);

    return {
      data,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNext: safePage < totalPages,
        hasPrev: safePage > 1,
      },
    };
  }

  /**
   * Fetches a single like by ID, enforcing ownership by the given user.
   *
   * Only non-soft-deleted likes are returned; a deleted like is treated the same
   * as non-existent from the caller's perspective.
   *
   * @param id - ULID of the like to retrieve.
   * @param userId - ULID of the user who must own the like.
   * @returns The like with decrypted target identity data.
   * @throws {LikeNotFoundException} When no non-deleted like with the given ID exists for this user.
   */
  async findOneForUser(id: string, userId: string) {
    const ctx = { likeId: id, userId };
    this.logger.debug('Fetching single like', ctx);

    const like = await this.prisma.like.findFirst({
      where: {
        id,
        senderUserId: userId,
        deletedAt: null,
      },
      select: LIKE_SELECT,
    });

    if (!like) {
      this.logger.warn('Like not found', ctx);
      throw new LikeNotFoundException(id);
    }

    this.logger.debug('Like found', { ...ctx, status: like.status });
    return this.attachPublicValue(like);
  }

  /**
   * Soft-deletes a PENDING like by stamping `deletedAt` and setting status to DELETED.
   *
   * The record is intentionally retained in the database for audit history. Only PENDING
   * likes may be deleted; MATCHED or VOIDED likes must be managed via their own lifecycle
   * endpoints. Emits a LIKE_DELETED audit event on success.
   *
   * @param id - ULID of the like to delete.
   * @param userId - ULID of the user who must own the like.
   * @returns `{ success: true }` on successful deletion.
   * @throws {LikeNotFoundException} When no non-deleted like with the given ID exists for this user.
   * @throws {InvalidLikeStateException} When the like is not in PENDING status.
   */
  async delete(id: string, userId: string) {
    const ctx = { likeId: id, userId };
    this.logger.log('Like deletion started', { ...ctx, step: 'init' });

    const like = await this.prisma.like.findFirst({
      where: { id, senderUserId: userId, deletedAt: null },
      include: {
        targetIdentity: {
          select: {
            id: true,
            type: true,
            publicValueMasked: true,
          },
        },
      },
    });

    if (!like) {
      this.logger.warn('Like not found for deletion', {
        ...ctx,
        step: 'fetch',
      });
      throw new LikeNotFoundException(id);
    }

    if (like.status !== LikeStatus.PENDING) {
      this.logger.warn('Like deletion failed: invalid status', {
        ...ctx,
        step: 'status_check',
        currentStatus: like.status,
        requiredStatus: LikeStatus.PENDING,
      });
      throw new InvalidLikeStateException();
    }

    this.logger.debug('Like status valid for deletion', {
      ...ctx,
      step: 'status_check',
      status: like.status,
    });

    try {
      await this.prisma.like.update({
        where: { id },
        data: {
          deletedAt: DateUtil.now(),
          status: LikeStatus.DELETED,
        },
      });
      this.logger.debug('Like record marked deleted', {
        ...ctx,
        step: 'persist_delete',
      });
    } catch (error) {
      this.logger.error('Failed to soft-delete like', {
        ...ctx,
        step: 'persist_delete',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.LIKE_DELETED,
      userId: userId,
      resourceId: id,
      metadata: {
        targetIdentityId: like.targetIdentityId,
        targetIdentityType: like.targetIdentity?.type,
        maskedValue: like.targetIdentity?.publicValueMasked ?? null,
        intent: like.intent,
      },
    });

    this.logger.event(LOG_EVENT.LIKE_DELETED, {
      ...ctx,
    });

    const decryptedLabel = await this.identityCryptoService.decryptText(
      like.label,
      CRYPTO_AAD.LIKE_LABEL,
    );

    this.eventEmitter.emit(
      LIKE_WITHDRAWN_EVENT,
      new LikeWithdrawnEvent(
        userId,
        like.targetIdentity?.publicValueMasked ?? '',
        decryptedLabel,
      ),
    );

    return { success: true };
  }

  /**
   * Updates the personal label on a like, regardless of its current status.
   *
   * Labels are a user-facing annotation (e.g. "Sarah from the gym") and are intentionally
   * updateable even after a like has been MATCHED or VOIDED, so users can always personalise
   * their history. Passing `null` in the DTO clears any existing label.
   *
   * @param id - ULID of the like to update.
   * @param userId - ULID of the user who must own the like.
   * @param dto - New label value; `null` clears the field.
   * @returns The updated like with decrypted target identity data.
   * @throws {LikeNotFoundException} When no non-deleted like with the given ID exists for this user.
   */
  async updateLabel(
    id: string,
    userId: string,
    dto: UpdateLikeLabelRequestDto,
  ) {
    const ctx = { likeId: id, userId };
    const hasLabel = dto.label !== null && dto.label !== undefined;
    this.logger.log('Like label update started', {
      ...ctx,
      step: 'init',
      hasLabel,
    });

    const like = await this.prisma.like.findFirst({
      where: { id, senderUserId: userId, deletedAt: null },
    });

    if (!like) {
      this.logger.warn('Like not found for label update', {
        ...ctx,
        step: 'fetch',
      });
      throw new LikeNotFoundException(id);
    }

    this.logger.debug('Like found for label update', {
      ...ctx,
      step: 'fetch',
      currentStatus: like.status,
    });

    const normalizedLabel =
      dto.label !== null &&
      dto.label !== undefined &&
      dto.label.trim().length > 0
        ? dto.label.trim()
        : null;

    const encryptedLabel = normalizedLabel
      ? await this.identityCryptoService.encryptText(
          normalizedLabel,
          CRYPTO_AAD.LIKE_LABEL,
        )
      : null;

    // Deliberately allow label updates on any non-deleted status (PENDING, MATCHED, VOIDED)
    // so the user can always personalise their history
    let updated;
    try {
      updated = await this.prisma.like.update({
        where: { id },
        data: { label: encryptedLabel },
        select: LIKE_SELECT,
      });
      this.logger.debug('Like label record updated', {
        ...ctx,
        step: 'persist_label',
      });
    } catch (error) {
      this.logger.error('Failed to update like label', {
        ...ctx,
        step: 'persist_label',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.LIKE_LABEL_UPDATED,
      userId,
      resourceId: id,
      metadata: {
        labelCleared: normalizedLabel === null,
      },
    });

    this.logger.event(LOG_EVENT.LIKE_LABEL_UPDATED, {
      ...ctx,
      labelCleared: normalizedLabel === null,
    });
    return this.attachPublicValue(updated);
  }

  // ----- Private helpers -----

  /**
   * Validates and builds the server-side masked identity hint when requested.
   *
   * Enforces:
   * - `notifyRecipientAnonymously` must be `true` (default).
   * - `identityId` must belong to `userId`, be active (`deletedAt: null`),
   *   be verified (`isVerified: true`), and be of type `PHONE` or `INSTAGRAM`.
   * - `revealedIndices` must pass length, bounds, and overexposure checks.
   */
  private async resolveMaskedIdentityHint(
    userId: string,
    dto: CreateLikeRequestDto,
  ): Promise<{
    senderHintIdentityId: string | null;
    senderMaskedHint: string | null;
    hintIdentityType?: IdentityType;
    hintRevealedCount?: number;
  }> {
    const identityId = dto.maskedIdentityHint?.identityId?.trim();
    const revealedIndices = dto.maskedIdentityHint?.revealedIndices;

    if (!identityId || !revealedIndices || revealedIndices.length === 0) {
      return { senderHintIdentityId: null, senderMaskedHint: null };
    }

    const notifyAnonymously = dto.notifyRecipientAnonymously ?? true;
    if (!notifyAnonymously) {
      this.logger.warn(
        'Masked identity hint rejected: notifyRecipientAnonymously is false',
        { userId, step: 'resolve_masked_hint' },
      );
      throw new InvalidMaskedHintException(
        'Masked identity hint can only be used when notifyRecipientAnonymously is enabled',
      );
    }

    const senderIdentity = await this.prisma.identity.findFirst({
      where: {
        id: identityId,
        userId,
        deletedAt: null,
      },
      select: {
        id: true,
        type: true,
        isVerified: true,
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
      },
    });

    if (!senderIdentity) {
      this.logger.warn(
        'Masked identity hint rejected: identity not found for user',
        {
          userId,
          senderHintIdentityId: identityId,
          step: 'resolve_masked_hint',
        },
      );
      throw new InvalidMaskedHintException(
        'Referenced hint identity was not found for this user',
      );
    }

    if (!senderIdentity.isVerified) {
      this.logger.warn(
        'Masked identity hint rejected: identity is not verified',
        {
          userId,
          senderHintIdentityId: senderIdentity.id,
          step: 'resolve_masked_hint',
        },
      );
      throw new InvalidMaskedHintException(
        'Masked identity hint can only be generated from a verified identity',
      );
    }

    let decryptedValue: string;
    try {
      decryptedValue = await this.identityCryptoService.decryptPublicValue({
        publicValueCiphertext: senderIdentity.publicValueCiphertext,
        publicValueIv: senderIdentity.publicValueIv,
        publicValueTag: senderIdentity.publicValueTag,
        publicValueWrappedKey: senderIdentity.publicValueWrappedKey,
        publicValueKeyId: senderIdentity.publicValueKeyId,
      });
    } catch (err) {
      this.logger.error('Failed to decrypt sender identity for masked hint', {
        userId,
        senderHintIdentityId: senderIdentity.id,
        step: 'resolve_masked_hint',
        err: serializeError(err),
      });
      throw err;
    }

    const result = buildMaskedIdentityHint(
      senderIdentity.type,
      decryptedValue,
      revealedIndices,
    );

    if (!result.valid) {
      this.logger.warn('Masked identity hint rejected: invalid hint config', {
        userId,
        senderHintIdentityId: senderIdentity.id,
        reason: result.reason,
        step: 'resolve_masked_hint',
      });
      throw new InvalidMaskedHintException(result.reason);
    }

    this.logger.debug('Masked identity hint resolved', {
      userId,
      senderHintIdentityId: senderIdentity.id,
      hintIdentityType: senderIdentity.type,
      revealedCount: result.revealedCount,
      step: 'resolve_masked_hint',
    });

    return {
      senderHintIdentityId: senderIdentity.id,
      senderMaskedHint: result.maskedHint,
      hintIdentityType: senderIdentity.type,
      hintRevealedCount: result.revealedCount,
    };
  }

  /**
   * Ensures a raw phone number is in E.164 format before it is hashed and encrypted.
   *
   * When `rawPhone` already starts with `+` and has the correct digit count it is returned
   * unchanged — no database round-trip is performed. When the country code is absent the
   * method fetches the sender's own verified PHONE identity via `IdentitiesService`,
   * extracts its country code prefix, and prepends it. If the sender has no verified
   * PHONE identity the original value is returned as-is (graceful degradation).
   *
   * @param rawPhone - Phone number as supplied by the client (may or may not include country code).
   * @param userId   - UUID of the authenticated user sending the like.
   * @returns The phone number in E.164 format, or unchanged if enrichment is not possible.
   */
  private async resolvePhoneWithCountryCode(
    rawPhone: string,
    userId: string,
  ): Promise<string> {
    if (isE164Phone(rawPhone)) {
      // Already fully qualified — no enrichment needed and no DB call required.
      return rawPhone;
    }

    const countryCode =
      await this.identitiesService.getSenderCountryCode(userId);

    if (!countryCode) {
      this.logger.warn(
        'Phone country code enrichment skipped: sender has no verified PHONE identity',
        { userId, step: 'country_code_enrichment' },
      );
      return rawPhone;
    }

    const enriched = `${countryCode}${rawPhone.trim()}`;
    this.logger.debug('Phone number enriched with sender country code', {
      userId,
      step: 'country_code_enrichment',
      countryCode,
    });
    return enriched;
  }

  /**
   * Decrypts `publicValue` across a list of likes using bounded concurrency to avoid
   * saturating KMS key-unwrap RPCs on cold Cloud Run containers when `limit` is high.
   */
  private async attachPublicValuesBatch<T extends RawLike>(rows: T[]) {
    const results: Array<Awaited<ReturnType<typeof this.attachPublicValue>>> =
      [];
    for (
      let i = 0;
      i < rows.length;
      i += LikesService.DECRYPT_BATCH_CONCURRENCY
    ) {
      const chunk = rows.slice(i, i + LikesService.DECRYPT_BATCH_CONCURRENCY);
      const decryptedChunk = await Promise.all(
        chunk.map((row) => this.attachPublicValue(row)),
      );
      results.push(...decryptedChunk);
    }
    return results;
  }

  /**
   * Resolves decrypted `publicValue` using inline selected encryption columns when
   * available (zero extra DB queries), falling back to `getDecryptedPublicValue`
   * only when crypto columns were omitted. Strips all raw crypto fields from output.
   */
  private async attachPublicValue<T extends RawLike>(
    like: T,
    explicitMatchId?: string | null,
    overrideStatus?: LikeStatus,
  ) {
    const {
      publicValueCiphertext,
      publicValueIv,
      publicValueTag,
      publicValueWrappedKey,
      publicValueKeyId,
      ...restTargetIdentity
    } = like.targetIdentity;

    const hasInlineCrypto =
      publicValueCiphertext !== undefined &&
      publicValueIv !== undefined &&
      publicValueTag !== undefined &&
      publicValueWrappedKey !== undefined &&
      typeof publicValueKeyId === 'string';

    const publicValue = hasInlineCrypto
      ? await this.identitiesService.decryptPublicValueFromRecord({
          publicValueCiphertext,
          publicValueIv,
          publicValueTag,
          publicValueWrappedKey,
          publicValueKeyId,
        })
      : await this.identitiesService.getDecryptedPublicValue(
          like.targetIdentity.id,
        );

    const status = overrideStatus ?? like.status;
    const matchId =
      explicitMatchId !== undefined
        ? explicitMatchId
        : status === LikeStatus.MATCHED
          ? (like.matchAsLikeOne?.id ?? like.matchAsLikeTwo?.id ?? null)
          : null;

    return {
      ...like,
      status,
      matchId,
      label: like.label,
      targetIdentity: {
        ...restTargetIdentity,
        publicValue,
      },
    };
  }
}
