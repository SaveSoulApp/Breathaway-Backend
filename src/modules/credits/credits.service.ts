import { Injectable } from '@nestjs/common';
import { CreditSource, CreditTransactionType, Prisma } from '@prisma/client';

import { DateUtil, dayjs } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  enqueuePostCommit,
  runInTransactionWithPostCommit,
} from '@infrastructure/database/transaction.utils';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';
import { PubSubEvent } from '@modules/pubsub/enums/pubsub-events.enum';
import { PubSubListener } from '@modules/pubsub/pubsub.decorator';

import {
  LedgerEntryNotFoundException,
  InvalidCreditSourceException,
  InsufficientCreditsException,
} from './application/exceptions';
import {
  ConsumeCreditsRequestDto,
  CreditExpiryBatchRequestDto,
  CreditLedgerQueryRequestDto,
  GrantCreditsRequestDto,
  PaginatedCreditLedgerResponseDto,
  ExpiringCreditItemDto,
} from './dto';
import { CreditStatusFilter } from './enums';
import {
  CREDIT_BUNDLE_EXPIRING_EVENT,
  CREDITS_PURCHASED_EVENT,
  CREDITS_USED_EVENT,
  CreditBundleExpiringEvent,
  CreditsPurchasedEvent,
  CreditsUsedEvent,
} from './events';

export interface RevokeCreditsForPaymentParams {
  userId: string;
  maxAmount: number;
  source: typeof CreditSource.REFUND | typeof CreditSource.CHARGEBACK;
  referenceId: string;
  /** Original `PURCHASE` transaction ID so refunds avoid draining unrelated newer orders. */
  purchaseTransactionId?: string;
}

export interface CandidateVoidLike {
  likeId: string;
  amount: number;
}

export interface RevokeCreditsForPaymentResult {
  requestedAmount: number;
  revokedAmount: number;
  shortfall: number;
  balanceAfter: number;
  /** Most recent LIKE_USAGE referenceIds (like IDs) attributable to the unrecovered shortfall. */
  candidateVoidLikeIds: string[];
  /** All unique LIKE_USAGE referenceIds in reverse-chronological order with their total debited credit amount. */
  candidateVoidLikes?: CandidateVoidLike[];
}

export interface RestoreCreditsForDisputeWinParams {
  userId: string;
  amount: number;
  referenceId: string;
}

interface LedgerBalanceRow {
  id?: string;
  transactionType: CreditTransactionType;
  amount: number;
  source: CreditSource;
  referenceId?: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}

interface AllocatedCreditBucket {
  id: string;
  referenceId: string | null;
  remaining: number;
  expiresAt: Date | null;
  createdAt: Date;
}

/**
 * Owns the credit economy domain — granting, consuming, querying, and expiring
 * user credit balances via an append-only double-entry ledger.
 *
 * All mutations write immutable `CreditLedger` rows rather than updating a
 * single balance field, which provides a full audit trail and supports
 * per-bundle expiration without destructive updates. This service is designed
 * to be composed into transactions by other modules (e.g., LikesService) via
 * the optional `tx` parameter on mutating methods.
 */
@Injectable()
export class CreditsService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
  ) {
    super(logger);
  }

  /**
   * Computes a user's current spendable credit balance in real-time, without
   * depending on the background expiry cron to reflect accurate numbers.
   *
   * **Why FIFO allocation, not a simple aggregate:**
   *
   * A naïve `sum(CREDITs) − sum(DEBITs)` aggregate is bundle-blind. Once some
   * bundles have expired, blindly subtracting all LIKE_USAGE debits from the
   * remaining active credits produces the wrong answer.
   *
   * Example: user has +5 (expires Jul 29) and +5 (expires Jul 31). They spend
   * 1 credit on Jul 23. On Jul 30, the Jul 29 bundle is expired. The correct
   * balance is **5** — the 1 spend was charged against the earliest-expiring
   * bundle so the Jul 31 bundle is completely untouched. A plain aggregate
   * incorrectly gives 4 (5 active − 1 debit).
   *
   * The fix applies the same **first-to-expire FIFO** strategy that
   * `expireCreditsForUsers` uses, but as a read-only in-memory pass:
   *
   * 1. Collect all non-`EXPIRED`-source DEBIT amounts as `remainingDebits`.
   *    (`EXPIRED` rows are cron-compensating entries that close the books on
   *    lapsed bundles — they are not genuine spends and must not be counted.)
   *
   * 2. Sort CREDIT bundles by earliest `expiresAt` first (null last).
   *
   * 3. Walk the sorted bundles, draining `remainingDebits` against each in
   *    turn. The unconsumed remainder of a bundle only contributes to the
   *    balance if that bundle has **not yet expired** at query time.
   *
   * This produces the correct result both before and after the cron runs,
   * making the balance cron-independent.
   *
   * @param userId - ULID of the user whose balance to compute.
   * @param tx     - Optional Prisma transaction client; falls back to the shared
   *                 PrismaService instance when omitted.
   * @returns The net spendable credit balance; returns `0` when no entries exist.
   */
  async getBalance(
    userId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    const client = tx ?? this.prisma;
    const now = DateUtil.now();

    const ledger = await client.creditLedger.findMany({
      where: { userId },
      select: {
        transactionType: true,
        amount: true,
        source: true,
        expiresAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    return this.computeBalanceFromLedger(ledger, now);
  }

  private allocateLedgerBuckets(
    ledger: LedgerBalanceRow[],
    asOf: Date,
  ): {
    activeBuckets: AllocatedCreditBucket[];
    expiredBuckets: AllocatedCreditBucket[];
    existingExpiredCreditIds: Set<string>;
  } {
    const existingExpiredCreditIds = new Set<string>();
    const events: LedgerBalanceRow[] = [];

    for (const row of ledger) {
      if (
        row.transactionType === CreditTransactionType.DEBIT &&
        row.source === CreditSource.EXPIRED
      ) {
        if (row.referenceId) {
          existingExpiredCreditIds.add(row.referenceId);
        }
        continue;
      }
      events.push(row);
    }

    // Chronological replay ensures a debit occurring AFTER a bundle expired
    // cannot be absorbed by that already-lapsed bundle. Credits sort ahead of
    // debits on identical timestamps so simultaneous grant+spend drains cleanly.
    events.sort((a, b) => {
      const diff = a.createdAt.getTime() - b.createdAt.getTime();
      if (diff !== 0) return diff;
      if (a.transactionType === b.transactionType) return 0;
      return a.transactionType === CreditTransactionType.CREDIT ? -1 : 1;
    });

    const compareBuckets = (
      a: AllocatedCreditBucket,
      b: AllocatedCreditBucket,
    ): number => {
      if (a.expiresAt && b.expiresAt) {
        if (a.expiresAt.getTime() === b.expiresAt.getTime()) {
          return a.createdAt.getTime() - b.createdAt.getTime();
        }
        return a.expiresAt.getTime() - b.expiresAt.getTime();
      }
      if (a.expiresAt && !b.expiresAt) return -1;
      if (!a.expiresAt && b.expiresAt) return 1;
      return a.createdAt.getTime() - b.createdAt.getTime();
    };

    const activeBuckets: AllocatedCreditBucket[] = [];
    const expiredBuckets: AllocatedCreditBucket[] = [];

    const flushExpiredAt = (timestamp: Date): void => {
      for (let i = activeBuckets.length - 1; i >= 0; i--) {
        const bucket = activeBuckets[i];
        if (
          bucket.expiresAt !== null &&
          bucket.expiresAt.getTime() <= timestamp.getTime()
        ) {
          if (bucket.remaining > 0) {
            expiredBuckets.push(bucket);
          }
          activeBuckets.splice(i, 1);
        }
      }
    };

    for (const ev of events) {
      flushExpiredAt(ev.createdAt);

      if (ev.transactionType === CreditTransactionType.CREDIT) {
        activeBuckets.push({
          id: ev.id ?? '',
          referenceId: ev.referenceId ?? null,
          remaining: ev.amount,
          expiresAt: ev.expiresAt,
          createdAt: ev.createdAt,
        });
        activeBuckets.sort(compareBuckets);
        continue;
      }

      let remainingToDrain = ev.amount;
      // Refund debits reverse permanent purchase grants; drain non-expiring
      // buckets first so an expiring BONUS bundle cannot shield or absorb a
      // refund of a permanent purchase.
      const drainOrder =
        ev.source === CreditSource.REFUND
          ? [
              ...activeBuckets.filter((b) => b.expiresAt === null),
              ...activeBuckets.filter((b) => b.expiresAt !== null),
            ]
          : activeBuckets;

      for (const bucket of drainOrder) {
        if (remainingToDrain <= 0) break;
        if (bucket.remaining <= 0) continue;
        const consumed = Math.min(bucket.remaining, remainingToDrain);
        bucket.remaining -= consumed;
        remainingToDrain -= consumed;
      }
    }

    flushExpiredAt(asOf);
    activeBuckets.sort(compareBuckets);

    return { activeBuckets, expiredBuckets, existingExpiredCreditIds };
  }

  /**
   * Computes a user's spendable credit balance from pre-fetched ledger rows using
   * the same first-to-expire FIFO allocation as `getBalance`.
   */
  computeBalanceFromRows(
    ledger: LedgerBalanceRow[],
    asOf: Date = DateUtil.now(),
  ): number {
    return this.computeBalanceFromLedger(ledger, asOf);
  }

  private computeBalanceFromLedger(
    ledger: LedgerBalanceRow[],
    now: Date,
  ): number {
    const { activeBuckets } = this.allocateLedgerBuckets(ledger, now);
    return activeBuckets.reduce(
      (sum, bucket) => sum + Math.max(0, bucket.remaining),
      0,
    );
  }

  /**
   * Returns a breakdown of a user's current spendable credit balance by listing
   * each active credit bundle along with its unconsumed remaining balance and
   * its expiry date.
   *
   * This applies the same first-to-expire FIFO allocation strategy as `getBalance`,
   * so that prior spends (debits) are properly deducted from the earliest expiring
   * bundles, and only the unconsumed remainder of unexpired bundles is returned.
   *
   * @param userId - ULID of the user whose expiring credits to compute.
   * @param tx     - Optional Prisma transaction client.
   * @param asOf   - Optional reference date for expiry evaluation (defaults to now).
   * @returns An array of active credit bundles and their remaining balances.
   */
  async getExpiringCredits(
    userId: string,
    tx?: Prisma.TransactionClient,
    asOf?: Date,
  ): Promise<ExpiringCreditItemDto[]> {
    const client = tx ?? this.prisma;
    const now = asOf ?? DateUtil.now();

    const ledger = await client.creditLedger.findMany({
      where: { userId },
      select: {
        id: true,
        transactionType: true,
        amount: true,
        source: true,
        referenceId: true,
        expiresAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const { activeBuckets } = this.allocateLedgerBuckets(ledger, now);

    return activeBuckets
      .filter((bucket) => bucket.remaining > 0)
      .map((bucket) => ({
        creditId: bucket.id,
        remainingBalance: bucket.remaining,
        expiresAt: bucket.expiresAt,
      }));
  }

  /**
   * Returns a paginated, filterable view of a user's credit ledger — their
   * full transaction history including earned, spent, and expired credits.
   *
   * Supports filtering by transaction type, credit source, date range,
   * expiry window, and reference ID search. Date-only `createdTo` strings
   * (without a `T` component) are automatically expanded to end-of-day UTC
   * so the filter is inclusive of all records on that calendar day.
   *
   * @param userId - ULID of the user whose ledger to query.
   * @param query  - Pagination, sorting, and filter parameters from the request.
   * @returns A paginated result set with entries and metadata (totals, page info).
   */
  async getLedger(
    userId: string,
    query: CreditLedgerQueryRequestDto,
  ): Promise<PaginatedCreditLedgerResponseDto> {
    const {
      page = 1,
      limit = 20,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      transactionType,
      creditStatus,
      source,
      createdFrom,
      createdTo,
      expiresWithinDays,
      search,
    } = query;

    const safeLimit = Math.min(100, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.CreditLedgerWhereInput = {
      userId,
    };

    if (transactionType) {
      where.transactionType = transactionType;
    }

    if (source && source.length > 0) {
      where.source = { in: source };
    }

    if (createdFrom || createdTo) {
      where.createdAt = {};
      if (createdFrom) {
        where.createdAt.gte = DateUtil.parse(createdFrom);
      }
      if (createdTo) {
        const to = DateUtil.parse(createdTo);
        // Date-only strings (no "T") are parsed as midnight UTC; shift to end-of-day
        // so the filter is inclusive of all records on that calendar day.
        if (!createdTo.includes('T')) {
          to.setUTCHours(23, 59, 59, 999);
        }
        where.createdAt.lte = to;
      }
    }

    if (search) {
      where.referenceId = {
        contains: search,
        mode: 'insensitive',
      };
    }

    const now = DateUtil.now();

    if (creditStatus) {
      if (creditStatus === CreditStatusFilter.ACTIVE) {
        where.expiresAt = { gt: now };
      } else if (creditStatus === CreditStatusFilter.EXPIRED) {
        where.expiresAt = { lte: now };
      }
    }

    if (expiresWithinDays) {
      const expiresAtMax = DateUtil.addDays(now, expiresWithinDays);
      where.expiresAt = {
        gt: now,
        lte: expiresAtMax,
      };
    }

    const orderBy: Prisma.CreditLedgerOrderByWithRelationInput = {
      [sortBy]: sortOrder,
    };

    const [total, data] = await Promise.all([
      this.prisma.creditLedger.count({ where }),
      this.prisma.creditLedger.findMany({
        where,
        orderBy,
        skip,
        take: safeLimit,
        select: {
          id: true,
          transactionType: true,
          amount: true,
          source: true,
          referenceId: true,
          expiresAt: true,
          createdAt: true,
        },
      }),
    ]);

    const totalPages = Math.ceil(total / safeLimit);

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
   * Fetches a single credit ledger entry by ID, scoped to the requesting user.
   *
   * The `userId` scope prevents users from reading other users' transaction
   * records even if they know a valid entry ULID.
   *
   * @param userId - ULID of the authenticated user; used to enforce row-level ownership.
   * @param id     - ULID of the ledger entry to retrieve.
   * @returns The matching ledger entry with its transaction details.
   * @throws {NotFoundException} When no entry exists for the given `id` owned by `userId`.
   */
  async getLedgerEntry(userId: string, id: string) {
    const entry = await this.prisma.creditLedger.findFirst({
      where: { id, userId },
      select: {
        id: true,
        transactionType: true,
        amount: true,
        source: true,
        referenceId: true,
        expiresAt: true,
        createdAt: true,
      },
    });

    if (!entry) {
      this.logger.warn('Ledger entry not found', {
        entryId: id,
        userId,
        step: 'fetch',
      });
      throw new LedgerEntryNotFoundException();
    }

    return entry;
  }

  /**
   * Adds credits to a user's account by writing a CREDIT ledger entry and
   * emitting an audit event for traceability.
   *
   * **Expiry policy:**
   * Credits are permanent by default (`expiresAt = null`). When `dto.expiryDays`
   * is supplied (intended for `BONUS`, `REFERRAL`, or `ADMIN` grants; `PURCHASE`
   * and `SUBSCRIPTION` callers omit `expiryDays` so paid credits never expire),
   * `expiresAt` is computed as `now + expiryDays` aligned to end-of-day in
   * `timezone` when provided, or UTC days otherwise.
   *
   * `LIKE_USAGE` is a system-only source reserved for automated debit
   * processing; manually granting credits under this source is blocked to
   * prevent misuse. Supports an optional Prisma transaction client so the
   * grant can be committed atomically alongside related operations (e.g.,
   * a purchase confirmation).
   *
   * @param dto      - Recipient, amount, source, optional reference ID, and optional expiry window in days.
   * @param tx       - Optional Prisma transaction client for atomic multi-step operations.
   * @param timezone - Optional IANA timezone string used to align `expiresAt` to the user's local end-of-day.
   * @returns The newly created `CreditLedger` record.
   * @throws {InvalidCreditSourceException} When `dto.source` is `LIKE_USAGE`.
   */
  async grantCredits(
    dto: GrantCreditsRequestDto,
    tx?: Prisma.TransactionClient,
    timezone?: string,
  ) {
    if (dto.source === CreditSource.LIKE_USAGE) {
      this.logger.warn(
        'Grant credits failed: LIKE_USAGE is a system-only source',
        {
          event: LOG_EVENT.CREDITS_GRANTED,
          userId: dto.userId,
          source: dto.source,
          step: 'validate',
        },
      );
      throw new InvalidCreditSourceException();
    }

    const client = tx ?? this.prisma;
    let ledger;
    try {
      // Credits are permanent by default (expiresAt = null).
      // Only BONUS, REFERRAL, and ADMIN grants may carry an explicit expiry
      // window via dto.expiryDays. PURCHASE and SUBSCRIPTION credits are
      // always permanent — customers paid for them.
      let expiresAt: Date | null = null;
      if (dto.expiryDays) {
        if (timezone) {
          expiresAt = dayjs
            .tz(DateUtil.now(), timezone)
            .add(dto.expiryDays, 'day')
            .endOf('day')
            .toDate();
        } else {
          expiresAt = DateUtil.addDays(DateUtil.now(), dto.expiryDays);
        }
      }

      ledger = await client.creditLedger.create({
        data: {
          userId: dto.userId,
          transactionType: CreditTransactionType.CREDIT,
          amount: Math.abs(dto.amount),
          source: dto.source,
          referenceId: dto.referenceId,
          expiresAt,
        },
      });
    } catch (error) {
      this.logger.error('Failed to grant credits', {
        userId: dto.userId,
        amount: dto.amount,
        step: 'persist_grant',
        err: serializeError(error),
      });
      throw error;
    }

    const purchaseBalance =
      dto.source === CreditSource.PURCHASE
        ? await this.getBalance(dto.userId, client)
        : undefined;

    // Defer audit/event emission until the enclosing transaction commits cleanly
    // (or flush immediately if called outside a managed transaction).
    enqueuePostCommit(client, () => {
      this.emitAuditLog({
        actionType: AuditActionType.CREDITS_GRANTED,
        userId: dto.userId,
        resourceId: ledger.id,
        metadata: {
          amount: Math.abs(dto.amount),
          source: dto.source,
          transactionId: dto.referenceId,
        },
      });

      this.logger.event(LOG_EVENT.CREDITS_GRANTED, {
        userId: dto.userId,
        ledgerId: ledger.id,
        amount: Math.abs(dto.amount),
        source: dto.source,
        referenceId: dto.referenceId ?? null,
        expiresAt: ledger.expiresAt?.toISOString() ?? null,
      });

      if (purchaseBalance !== undefined) {
        this.eventEmitter.emit(
          CREDITS_PURCHASED_EVENT,
          new CreditsPurchasedEvent(
            dto.userId,
            dto.amount,
            purchaseBalance,
            dto.referenceId,
            ledger.expiresAt,
          ),
        );
      }
    });

    return ledger;
  }

  /**
   * Deducts credits from a user's account by writing a `LIKE_USAGE` DEBIT
   * ledger entry, enforcing that the balance is sufficient before the write.
   *
   * The balance check and ledger insert are designed to be wrapped in a
   * Prisma transaction by the caller to prevent concurrent over-spend.
   * Emits a `USAGE_TRIGGERED` audit event on success.
   *
   * @param dto - Target user, amount to deduct, and an optional reference ID
   *              linking this debit to the triggering resource (e.g., a Like ID).
   * @param tx  - Optional Prisma transaction client; strongly recommended to
   *              prevent race conditions on concurrent debit requests.
   * @returns The newly created DEBIT `CreditLedger` record.
   * @throws {BadRequestException} When the user's current balance is less than `dto.amount`.
   */
  async consumeCredits(
    dto: ConsumeCreditsRequestDto,
    tx?: Prisma.TransactionClient,
  ) {
    if (tx) {
      return this.executeConsumeCredits(dto, tx);
    }

    return runInTransactionWithPostCommit(this.prisma, (innerTx) =>
      this.executeConsumeCredits(dto, innerTx),
    );
  }

  private async executeConsumeCredits(
    dto: ConsumeCreditsRequestDto,
    client: Prisma.TransactionClient,
  ) {
    // Acquire a per-user row lock inside the transaction to serialize concurrent
    // credit debits and prevent READ COMMITTED TOCTOU double-spending.
    if (typeof (client as { $queryRaw?: unknown }).$queryRaw === 'function') {
      await client.$queryRaw`SELECT id FROM "User" WHERE id = ${dto.userId} FOR UPDATE`;
    }

    const hasSufficient = await this.hasSufficientCredits(
      dto.userId,
      dto.amount,
      client,
    );

    if (!hasSufficient) {
      this.logger.warn('Consume credits failed: insufficient credits', {
        userId: dto.userId,
        amount: dto.amount,
        step: 'validate',
      });
      throw new InsufficientCreditsException();
    }

    let ledger;
    try {
      ledger = await client.creditLedger.create({
        data: {
          userId: dto.userId,
          transactionType: CreditTransactionType.DEBIT,
          amount: Math.abs(dto.amount),
          source: CreditSource.LIKE_USAGE,
          referenceId: dto.referenceId,
        },
      });
    } catch (error) {
      this.logger.error('Failed to consume credits', {
        userId: dto.userId,
        amount: dto.amount,
        step: 'persist_consume',
        err: serializeError(error),
      });
      throw error;
    }

    const postConsumeBalance =
      ledger.source === CreditSource.LIKE_USAGE
        ? await this.getBalance(dto.userId, client)
        : undefined;

    enqueuePostCommit(client, () => {
      this.emitAuditLog({
        actionType: AuditActionType.USAGE_TRIGGERED,
        userId: dto.userId,
        resourceId: ledger.id,
        metadata: {
          amount: Math.abs(dto.amount),
          usageType: CreditSource.LIKE_USAGE,
        },
      });

      this.logger.event(LOG_EVENT.CREDITS_DEDUCTED, {
        userId: dto.userId,
        amount: Math.abs(dto.amount),
        ledgerId: ledger.id,
        referenceId: dto.referenceId ?? null,
      });

      if (postConsumeBalance !== undefined) {
        this.eventEmitter.emit(
          CREDITS_USED_EVENT,
          new CreditsUsedEvent(
            dto.userId,
            Math.abs(dto.amount),
            postConsumeBalance,
          ),
        );
      }
    });

    return ledger;
  }

  /**
   * Checks whether a user holds enough credits to cover a required spend,
   * without modifying any ledger state.
   *
   * Delegates the balance computation to `getBalance`, accepting the same
   * optional transaction client to allow atomic read-then-write patterns.
   *
   * @param userId         - ULID of the user to check.
   * @param requiredAmount - Minimum credit balance required; defaults to `1`.
   * @param tx             - Optional Prisma transaction client for consistency
   *                         within an ongoing transaction.
   * @returns `true` when the user's balance meets or exceeds `requiredAmount`.
   */
  async hasSufficientCredits(
    userId: string,
    requiredAmount = 1,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const balance = await this.getBalance(userId, tx);
    return balance >= requiredAmount;
  }

  /**
   * Claws back up to `maxAmount` credits from a user's spendable balance in
   * response to a refund or chargeback, clamping the resulting balance at `0`.
   *
   * When `availableBalance < maxAmount`, returns the unrecovered `shortfall` and
   * the most recent `LIKE_USAGE` `referenceId`s covering that shortfall so the
   * caller can invalidate only the likes attributable to the unrecovered credits
   * without touching likes funded by earlier legitimate credit buckets.
   */
  async revokeCreditsForPaymentEvent(
    params: RevokeCreditsForPaymentParams,
    tx?: Prisma.TransactionClient,
  ): Promise<RevokeCreditsForPaymentResult> {
    if (tx) {
      return this.executeRevokeCreditsForPaymentEvent(params, tx);
    }

    return runInTransactionWithPostCommit(this.prisma, (innerTx) =>
      this.executeRevokeCreditsForPaymentEvent(params, innerTx),
    );
  }

  private async executeRevokeCreditsForPaymentEvent(
    params: RevokeCreditsForPaymentParams,
    client: Prisma.TransactionClient,
  ): Promise<RevokeCreditsForPaymentResult> {
    const { userId, maxAmount, source, referenceId } = params;
    const requestedAmount = Math.max(0, Math.floor(maxAmount));

    if (typeof (client as { $queryRaw?: unknown }).$queryRaw === 'function') {
      await client.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    }

    const now = DateUtil.now();
    const ledger = await client.creditLedger.findMany({
      where: { userId },
      select: {
        id: true,
        transactionType: true,
        amount: true,
        source: true,
        referenceId: true,
        expiresAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const { activeBuckets } = this.allocateLedgerBuckets(ledger, now);
    const availableBalance = activeBuckets.reduce(
      (sum, bucket) => sum + Math.max(0, bucket.remaining),
      0,
    );
    const orderBucketRemaining = params.purchaseTransactionId
      ? activeBuckets
          .filter(
            (bucket) =>
              bucket.referenceId === params.purchaseTransactionId &&
              bucket.remaining > 0,
          )
          .reduce((sum, bucket) => sum + bucket.remaining, 0)
      : null;

    // For merchant/support refunds, avoid clawing back credits belonging to
    // unrelated newer orders when the refunded order's bundle is already spent.
    const capBalance =
      source === CreditSource.REFUND && orderBucketRemaining !== null
        ? Math.min(availableBalance, orderBucketRemaining)
        : availableBalance;
    const revokedAmount = Math.min(requestedAmount, capBalance);
    const shortfall = Math.max(0, requestedAmount - revokedAmount);
    const balanceAfter = availableBalance - revokedAmount;

    if (revokedAmount > 0) {
      let debitEntry: { id: string };
      try {
        debitEntry = await client.creditLedger.create({
          data: {
            userId,
            transactionType: CreditTransactionType.DEBIT,
            amount: revokedAmount,
            source,
            referenceId,
          },
          select: { id: true },
        });
      } catch (error) {
        this.logger.error('Failed to revoke credits for payment event', {
          userId,
          requestedAmount,
          revokedAmount,
          source,
          referenceId,
          step: 'persist_revoke',
          err: serializeError(error),
        });
        throw error;
      }

      enqueuePostCommit(client, () => {
        this.emitAuditLog({
          actionType: AuditActionType.CREDITS_REVOKED,
          userId,
          resourceId: debitEntry.id,
          metadata: {
            requestedAmount,
            revokedAmount,
            shortfall,
            source,
            referenceId,
          },
        });

        this.logger.event(LOG_EVENT.CREDITS_REVOKED, {
          userId,
          ledgerId: debitEntry.id,
          requestedAmount,
          revokedAmount,
          shortfall,
          source,
          referenceId,
        });
      });
    }

    const candidateVoidLikeIds: string[] = [];
    const candidateVoidLikes: CandidateVoidLike[] = [];
    if (shortfall > 0) {
      const likeUsagesDesc = ledger
        .filter(
          (l) =>
            l.transactionType === CreditTransactionType.DEBIT &&
            l.source === CreditSource.LIKE_USAGE &&
            Boolean(l.referenceId),
        )
        .reverse();

      let remainingShortfall = shortfall;
      const seen = new Set<string>();
      const usageAmountByLike = new Map<string, number>();

      for (const usage of likeUsagesDesc) {
        const likeId = usage.referenceId!;
        usageAmountByLike.set(
          likeId,
          (usageAmountByLike.get(likeId) ?? 0) + usage.amount,
        );
        if (!seen.has(likeId)) {
          seen.add(likeId);
          if (remainingShortfall > 0) {
            candidateVoidLikeIds.push(likeId);
          }
          candidateVoidLikes.push({ likeId, amount: 0 });
        }
        if (remainingShortfall > 0) {
          remainingShortfall -= usage.amount;
        }
      }

      for (const entry of candidateVoidLikes) {
        entry.amount = usageAmountByLike.get(entry.likeId) ?? 0;
      }
    }

    return {
      requestedAmount,
      revokedAmount,
      shortfall,
      balanceAfter,
      candidateVoidLikeIds,
      ...(shortfall > 0 ? { candidateVoidLikes } : {}),
    };
  }

  /**
   * Restores clawed-back credits when BreathAway wins a payment dispute (`WON`).
   * Writes a permanent `CREDIT` entry with `source = DISPUTE_REVERSAL`.
   */
  async restoreCreditsForDisputeWin(
    params: RestoreCreditsForDisputeWinParams,
    tx?: Prisma.TransactionClient,
  ) {
    if (tx) {
      return this.executeRestoreCreditsForDisputeWin(params, tx);
    }

    return runInTransactionWithPostCommit(this.prisma, (innerTx) =>
      this.executeRestoreCreditsForDisputeWin(params, innerTx),
    );
  }

  private async executeRestoreCreditsForDisputeWin(
    params: RestoreCreditsForDisputeWinParams,
    client: Prisma.TransactionClient,
  ) {
    const restoreAmount = Math.max(0, Math.floor(params.amount));
    if (restoreAmount === 0) {
      return null;
    }

    if (typeof (client as { $queryRaw?: unknown }).$queryRaw === 'function') {
      await client.$queryRaw`SELECT id FROM "User" WHERE id = ${params.userId} FOR UPDATE`;
    }

    let ledger;
    try {
      ledger = await client.creditLedger.create({
        data: {
          userId: params.userId,
          transactionType: CreditTransactionType.CREDIT,
          amount: restoreAmount,
          source: CreditSource.DISPUTE_REVERSAL,
          referenceId: params.referenceId,
          expiresAt: null,
        },
      });
    } catch (error) {
      this.logger.error('Failed to restore credits for won dispute', {
        userId: params.userId,
        amount: restoreAmount,
        referenceId: params.referenceId,
        step: 'persist_restore',
        err: serializeError(error),
      });
      throw error;
    }

    enqueuePostCommit(client, () => {
      this.emitAuditLog({
        actionType: AuditActionType.CREDITS_RESTORED,
        userId: params.userId,
        resourceId: ledger.id,
        metadata: {
          amount: restoreAmount,
          source: CreditSource.DISPUTE_REVERSAL,
          referenceId: params.referenceId,
        },
      });

      this.logger.event(LOG_EVENT.CREDITS_RESTORED, {
        userId: params.userId,
        ledgerId: ledger.id,
        amount: restoreAmount,
        source: CreditSource.DISPUTE_REVERSAL,
        referenceId: params.referenceId,
      });
    });

    return ledger;
  }

  /**
   * Core expiration worker for a bounded list of users.
   *
   * Applies the FIFO-with-expiry allocation strategy for each supplied `userId`:
   * prior debits are consumed against the earliest-expiring credits first, and
   * only the unconsumed portion of a bundle that has passed `asOf` is expired
   * via a compensating DEBIT row. This makes the method safe to retry — if a
   * batch has already been partially processed, re-running it produces zero new
   * rows for users whose bundles were already fully expired (`unusedAmount` will
   * be 0 because the prior DEBIT rows are already included in the ledger scan).
   *
   * @param userIds - Bounded list of user IDs to evaluate in this batch.
   * @param asOf    - Authoritative point-in-time for expiry evaluation, pinned
   *                  by the fan-out coordinator so all batches share the same
   *                  snapshot regardless of delivery lag.
   * @returns A summary with the count of users processed and DEBIT rows inserted.
   */
  async expireCreditsForUsers(
    userIds: string[],
    asOf: Date,
  ): Promise<{ processedUsers: number; expiredDebitsInserted: number }> {
    let processedUsers = 0;
    let expiredDebitsInserted = 0;

    for (const userId of userIds) {
      const expireResult = await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
        }

        const ledger = await tx.creditLedger.findMany({
          where: { userId },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            transactionType: true,
            amount: true,
            source: true,
            referenceId: true,
            expiresAt: true,
            createdAt: true,
          },
        });

        const { expiredBuckets, existingExpiredCreditIds } =
          this.allocateLedgerBuckets(ledger, asOf);

        const expirationsToInsert: Prisma.CreditLedgerCreateManyInput[] =
          expiredBuckets
            .filter(
              (bucket) => bucket.id && !existingExpiredCreditIds.has(bucket.id),
            )
            .map((bucket) => ({
              userId,
              transactionType: CreditTransactionType.DEBIT,
              amount: bucket.remaining,
              source: CreditSource.EXPIRED,
              referenceId: bucket.id,
              createdAt: asOf,
            }));

        if (expirationsToInsert.length === 0) {
          return {
            insertedCount: 0,
            expiredAmount: 0,
            referenceIds: [] as string[],
          };
        }

        try {
          const result = await tx.creditLedger.createMany({
            data: expirationsToInsert,
            skipDuplicates: true,
          });
          const insertedCount = result?.count ?? expirationsToInsert.length;
          return {
            insertedCount,
            expiredAmount: expirationsToInsert.reduce(
              (sum, entry) => sum + entry.amount,
              0,
            ),
            referenceIds: expirationsToInsert
              .map((entry) => entry.referenceId)
              .filter((id): id is string => typeof id === 'string'),
          };
        } catch (error) {
          this.logger.error('Failed to expire credits for user', {
            userId,
            step: 'persist_expire',
            err: serializeError(error),
          });
          throw error;
        }
      });

      if (expireResult.insertedCount > 0) {
        this.emitAuditLog({
          actionType: AuditActionType.CREDITS_EXPIRED,
          userId,
          actorType: AuditActorType.SYSTEM,
          occurredAt: asOf.toISOString(),
          metadata: {
            expiredAmount: expireResult.expiredAmount,
            bundleCount: expireResult.insertedCount,
            referenceIds: expireResult.referenceIds,
            asOf: asOf.toISOString(),
          },
        });
      }

      expiredDebitsInserted += expireResult.insertedCount;
      processedUsers++;
    }

    return { processedUsers, expiredDebitsInserted };
  }

  /**
   * Pub/Sub listener that receives a single paginated batch of user IDs from
   * the fan-out coordinator and runs credit expiration for exactly those users.
   *
   * Invoked by the GCP Pub/Sub push subscription on the `credit-expiry` topic.
   * The `asOf` timestamp in the payload is the coordinator's snapshot of `now`,
   * ensuring all batches evaluate expiry at the same point in time.
   *
   * Retries are safe: the allocation algorithm is idempotent for users whose
   * bundles have already been expired in a prior attempt.
   *
   * @param payload - Decoded Pub/Sub message body containing `userIds` and `asOf`.
   */
  @PubSubListener(PubSubEvent.CREDIT_EXPIRY_BATCH)
  async handleExpiryBatch(payload: CreditExpiryBatchRequestDto): Promise<void> {
    const asOf = DateUtil.parse(payload.asOf);
    const ctx = {
      userIdsCount: payload.userIds.length,
      asOf: payload.asOf,
    };

    this.logger.debug('Processing credit expiry batch', {
      ...ctx,
      step: 'process_batch',
    });

    const { processedUsers, expiredDebitsInserted } =
      await this.expireCreditsForUsers(payload.userIds, asOf);

    this.logger.log('Credit expiry batch completed', {
      ...ctx,
      processedUsers,
      expiredDebitsInserted,
      step: 'complete',
    });
  }

  /**
   * Pub/Sub listener that receives a batch of user IDs from the warning fan-out
   * coordinator and emits `CREDIT_BUNDLE_EXPIRING_EVENT` warnings for bundles
   * expiring within `(asOf, asOf + 7 days]`.
   *
   * Once-per-window delivery relies on the daily scheduler targeting discrete
   * rolling horizons rather than stateful deduplication inside this handler.
   *
   * @param payload - Decoded Pub/Sub message body containing `userIds` and `asOf`.
   */
  @PubSubListener(PubSubEvent.CREDIT_EXPIRY_WARNING_BATCH)
  async handleExpiryWarningBatch(
    payload: CreditExpiryBatchRequestDto,
  ): Promise<void> {
    const asOf = DateUtil.parse(payload.asOf);
    // Target window end is asOf + 7 days
    const targetEnd = DateUtil.addDays(asOf, 7);
    const ctx = {
      userIdsCount: payload.userIds.length,
      asOf: payload.asOf,
      targetEnd: targetEnd.toISOString(),
    };

    this.logger.debug('Processing credit expiry warning batch', {
      ...ctx,
      step: 'process_batch',
    });

    let warnedUsers = 0;
    const BATCH_CONCURRENCY = 10;

    for (let i = 0; i < payload.userIds.length; i += BATCH_CONCURRENCY) {
      const chunk = payload.userIds.slice(i, i + BATCH_CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (userId) => {
          const expiringCredits = await this.getExpiringCredits(
            userId,
            undefined,
            asOf,
          );

          // Identify bundles expiring in the warning window (asOf, targetEnd]
          const targetBundles = expiringCredits.filter(
            (b) =>
              b.expiresAt && b.expiresAt > asOf && b.expiresAt <= targetEnd,
          );

          if (targetBundles.length === 0) {
            return false;
          }

          // Pick the earliest expiring bundle to anchor the notification date
          const earliest = targetBundles[0];
          const earliestDateStr = earliest
            .expiresAt!.toISOString()
            .slice(0, 10);

          // Sum unconsumed credits expiring on that same earliest date
          const expiringCount = targetBundles
            .filter(
              (b) =>
                b.expiresAt!.toISOString().slice(0, 10) === earliestDateStr,
            )
            .reduce((sum, b) => sum + b.remainingBalance, 0);

          const daysRemaining = Math.max(
            1,
            Math.round(
              (earliest.expiresAt!.getTime() - asOf.getTime()) /
                (1000 * 60 * 60 * 24),
            ),
          );
          const isUrgent = daysRemaining <= 2;
          const urgency = isUrgent ? 'warning' : 'info';

          this.eventEmitter.emit(
            CREDIT_BUNDLE_EXPIRING_EVENT,
            new CreditBundleExpiringEvent(
              userId,
              expiringCount,
              earliestDateStr,
              daysRemaining,
              urgency,
              isUrgent,
            ),
          );
          return true;
        }),
      );
      warnedUsers += results.filter(Boolean).length;
    }

    this.logger.log('Credit expiry warning batch completed', {
      ...ctx,
      warnedUsers,
      step: 'complete',
    });
  }
}
