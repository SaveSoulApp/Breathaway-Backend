import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IdentityType,
  WhatsAppDeliveryStatus,
  type WhatsAppDeliveryTracker,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { normalizeIdentityValue } from '@common/utils/identity.utils';
import { maskPhoneNumber } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';

import { NotificationType } from '../enums/notification-type.enum';
import {
  type IWhatsAppAdapter,
  WHATSAPP_ADAPTER_TOKEN,
} from './adapters/whatsapp-adapter.interface';
import {
  META_MARKETING_CAP_ERROR_CODE,
  TRANSIENT_META_SEND_ERROR_CODES,
  WhatsAppSendError,
} from './whatsapp-delivery.errors';
import { WhatsAppRetryEligibilityService } from './whatsapp-retry-eligibility.service';

const DEFAULT_RETRY_DELAYS_HOURS = [1, 2, 4, 8, 12];
const DEFAULT_TRANSIENT_RETRY_MINUTES = 5;
const DEFAULT_STATUS_MAX_AGE_HOURS = 24;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_CONCURRENCY = 3;
const INITIAL_STATUS_CHECK_DELAY_MS = 60 * 1000; // 1 minute
const SECOND_STATUS_CHECK_DELAY_MS = 10 * 60 * 1000; // 10 minutes
const SUBSEQUENT_STATUS_CHECK_DELAY_MS = 60 * 60 * 1000; // 1 hour
const PROCESSING_LEASE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const DUE_GRACE_WINDOW_MS = 2 * 60 * 1000; // 2-minute tolerance for hourly cron jitter/drift
const DEFAULT_EXHAUSTED_RETENTION_DAYS = 30;
const MAX_ERROR_MESSAGE_LENGTH = 512;

export interface RecordAcceptedSendInput {
  to: string;
  notificationType: NotificationType;
  template: string;
  language?: string;
  params?: Record<string, unknown>;
  messageId?: string;
  userId?: string | null;
  dedupKey?: string;
  referenceType?: string;
  referenceId?: string;
}

export interface RecordSendFailureInput {
  to: string;
  notificationType: NotificationType;
  template: string;
  language?: string;
  params?: Record<string, unknown>;
  userId?: string | null;
  dedupKey?: string;
  referenceType?: string;
  referenceId?: string;
  error: WhatsAppSendError;
}

export interface WhatsAppDeliveryBatchSummary {
  claimed: number;
  delivered: number;
  pendingStatus: number;
  scheduledRetry: number;
  resent: number;
  skippedStale: number;
  exhausted: number;
}

type RowOutcome =
  | 'delivered'
  | 'pendingStatus'
  | 'scheduledRetry'
  | 'resent'
  | 'skippedStale'
  | 'exhausted';

/**
 * Tracks accepted WhatsApp template sends, polls LiteApp `/send/status` until `final: true`,
 * deletes confirmed deliveries (`delivered` / `read`), and orchestrates exponential backoff retries
 * for Meta marketing cap (`131049`), rate-limit (`429`), and transient Meta send-time failures.
 */
@Injectable()
export class WhatsAppDeliveryRetryService extends BaseService {
  private readonly enabled: boolean;
  private readonly retryDelaysHours: number[];
  private readonly transientSendRetryMinutes: number;
  private readonly statusMaxAgeHours: number;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly exhaustedRetentionDays: number;

  constructor(
    loggerService: LoggerService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly eligibilityService: WhatsAppRetryEligibilityService,
    @Inject(WHATSAPP_ADAPTER_TOKEN)
    private readonly whatsAppAdapter: IWhatsAppAdapter,
  ) {
    super(loggerService);

    this.enabled = this.configService.get<boolean>(
      'WHATSAPP_RETRY_ENABLED',
      true,
    );
    this.retryDelaysHours = this.parseRetryDelaysHours(
      this.configService.get<string>('WHATSAPP_RETRY_DELAYS_HOURS'),
    );
    this.transientSendRetryMinutes =
      this.configService.get<number>('WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES') ??
      DEFAULT_TRANSIENT_RETRY_MINUTES;
    this.statusMaxAgeHours =
      this.configService.get<number>('WHATSAPP_STATUS_MAX_AGE_HOURS') ??
      DEFAULT_STATUS_MAX_AGE_HOURS;
    this.batchSize =
      this.configService.get<number>('WHATSAPP_RETRY_BATCH_SIZE') ??
      DEFAULT_BATCH_SIZE;
    this.concurrency =
      this.configService.get<number>('WHATSAPP_RETRY_CONCURRENCY') ??
      DEFAULT_CONCURRENCY;
    this.exhaustedRetentionDays =
      this.configService.get<number>('WHATSAPP_EXHAUSTED_RETENTION_DAYS') ??
      DEFAULT_EXHAUSTED_RETENTION_DAYS;
  }

  /**
   * Returns `true` when an active (`AWAITING_STATUS`, `PENDING_RETRY`, or `PROCESSING`) tracker
   * already exists for the recipient phone and notification type, preventing duplicate sends during retries.
   */
  async hasActiveTracker(
    to: string,
    notificationType: NotificationType,
  ): Promise<boolean> {
    if (!this.enabled || !to) {
      return false;
    }

    try {
      const phoneHash = await this.computePhoneHash(to);
      const existing = await this.prisma.whatsAppDeliveryTracker.findFirst({
        where: {
          recipientPhoneHash: Buffer.from(phoneHash),
          notificationType,
          status: {
            in: [
              WhatsAppDeliveryStatus.AWAITING_STATUS,
              WhatsAppDeliveryStatus.PENDING_RETRY,
              WhatsAppDeliveryStatus.PROCESSING,
            ],
          },
        },
        select: { id: true },
      });
      return Boolean(existing);
    } catch (error) {
      this.logger.warn('Failed to check active WhatsApp delivery tracker', {
        recipient: maskPhoneNumber(to),
        notificationType,
        step: 'check_active_tracker',
        err: serializeError(error),
      });
      return false;
    }
  }

  /**
   * Temporarily persists an accepted (`200`, `final: false`) WhatsApp send so the cron job
   * can poll `GET /send/status` and either delete it on delivery or schedule retries on `131049`.
   */
  async recordAcceptedSend(input: RecordAcceptedSendInput): Promise<void> {
    if (!this.enabled) {
      return;
    }

    if (!input.messageId) {
      this.logger.warn(
        'LiteApp accepted send without returning a messageId; skipping status tracking',
        {
          recipient: maskPhoneNumber(input.to),
          notificationType: input.notificationType,
          template: input.template,
          step: 'record_accepted_send',
        },
      );
      return;
    }

    try {
      const now = DateUtil.now();
      const { recipientPhoneEncrypted, recipientPhoneHash, paramsEncrypted } =
        await this.encryptPayload(input.to, input.params);

      await this.prisma.whatsAppDeliveryTracker.create({
        data: {
          userId: input.userId ?? null,
          recipientPhoneEncrypted,
          recipientPhoneHash: Buffer.from(recipientPhoneHash),
          notificationType: input.notificationType,
          template: input.template,
          language: input.language ?? 'en',
          paramsEncrypted,
          dedupKey: input.dedupKey ?? null,
          referenceType: input.referenceType ?? null,
          referenceId: input.referenceId ?? null,
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          providerMessageId: input.messageId,
          lastSentAt: now,
          statusCheckCount: 0,
          retryCount: 0,
          transientRetryUsed: false,
          nextActionAt: new Date(now.getTime() + INITIAL_STATUS_CHECK_DELAY_MS),
        },
      });
    } catch (error) {
      this.logger.error(
        'Failed to persist WhatsApp delivery tracker for accepted send',
        {
          recipient: maskPhoneNumber(input.to),
          notificationType: input.notificationType,
          messageId: input.messageId,
          step: 'record_accepted_send',
          err: serializeError(error),
        },
      );
    }
  }

  /**
   * Records a retryable send-time failure (`429 rate_limited` or transient Meta codes
   * `131000`, `131016`, `130429`, `131056`) so the cron worker can re-attempt later.
   * Returns `true` if persisted for retry; `false` if permanent or tracking is disabled.
   */
  async recordRetryableSendFailure(
    input: RecordSendFailureInput,
  ): Promise<boolean> {
    if (!this.enabled || input.error.retryKind === 'PERMANENT') {
      return false;
    }

    const now = DateUtil.now();
    const isTransientMeta = input.error.retryKind === 'TRANSIENT_META';

    let nextActionAt: Date;
    if (isTransientMeta) {
      nextActionAt = new Date(
        now.getTime() + this.transientSendRetryMinutes * 60 * 1000,
      );
    } else {
      const firstDelayHours = this.retryDelaysHours[0];
      if (firstDelayHours === undefined) {
        return false;
      }
      nextActionAt = new Date(now.getTime() + firstDelayHours * 60 * 60 * 1000);
    }

    try {
      const { recipientPhoneEncrypted, recipientPhoneHash, paramsEncrypted } =
        await this.encryptPayload(input.to, input.params);

      await this.prisma.whatsAppDeliveryTracker.create({
        data: {
          userId: input.userId ?? null,
          recipientPhoneEncrypted,
          recipientPhoneHash: Buffer.from(recipientPhoneHash),
          notificationType: input.notificationType,
          template: input.template,
          language: input.language ?? 'en',
          paramsEncrypted,
          dedupKey: input.dedupKey ?? null,
          referenceType: input.referenceType ?? null,
          referenceId: input.referenceId ?? null,
          status: WhatsAppDeliveryStatus.PENDING_RETRY,
          providerMessageId: null,
          lastSentAt: null,
          statusCheckCount: 0,
          retryCount: 0,
          transientRetryUsed: isTransientMeta,
          nextActionAt,
          lastErrorCode: input.error.errorCode ?? null,
          lastErrorMessage: this.truncateErrorMessage(input.error.message),
        },
      });

      this.logger.log(
        'Queued retryable WhatsApp send failure for background retry',
        {
          recipient: maskPhoneNumber(input.to),
          notificationType: input.notificationType,
          retryKind: input.error.retryKind,
          errorCode: input.error.errorCode,
          nextActionAt: nextActionAt.toISOString(),
          step: 'record_retryable_send_failure',
        },
      );

      return true;
    } catch (error) {
      this.logger.error('Failed to persist retryable WhatsApp send failure', {
        recipient: maskPhoneNumber(input.to),
        notificationType: input.notificationType,
        step: 'record_retryable_send_failure',
        err: serializeError(error),
      });
      return false;
    }
  }

  /**
   * Cron entry point: recovers any stale `PROCESSING` leases, claims a bounded batch of due
   * `AWAITING_STATUS` and `PENDING_RETRY` rows, evaluates status or resends via LiteApp,
   * and updates or deletes rows accordingly.
   */
  async processDueDeliveries(): Promise<WhatsAppDeliveryBatchSummary> {
    const summary: WhatsAppDeliveryBatchSummary = {
      claimed: 0,
      delivered: 0,
      pendingStatus: 0,
      scheduledRetry: 0,
      resent: 0,
      skippedStale: 0,
      exhausted: 0,
    };

    if (!this.enabled) {
      this.logger.debug(
        'WhatsApp delivery retry job skipped: feature disabled',
        { step: 'disabled' },
      );
      return summary;
    }

    const now = DateUtil.now();
    await this.recoverStaleProcessingLeases(now);
    await this.purgeExpiredExhaustedRows(now);

    const claimedRows = await this.claimDueRows(now);
    if (claimedRows.length === 0) {
      return summary;
    }

    summary.claimed = claimedRows.length;

    this.logger.log('Processing due WhatsApp delivery trackers', {
      claimedCount: claimedRows.length,
      step: 'process_batch_start',
    });

    let batchErrors = 0;

    for (let i = 0; i < claimedRows.length; i += this.concurrency) {
      const chunk = claimedRows.slice(i, i + this.concurrency);
      const results = await Promise.allSettled(
        chunk.map((row) => this.processSingleRow(row)),
      );

      for (const result of results) {
        if (result.status === 'fulfilled') {
          summary[result.value]++;
        } else {
          batchErrors++;
          this.logger.error('Unexpected error processing WhatsApp tracker', {
            step: 'process_row_error',
            err: serializeError(result.reason),
          });
        }
      }
    }

    if (summary.exhausted > 0 || batchErrors > 0) {
      this.logger.warn(
        'WhatsApp delivery batch had exhausted trackers or processing errors',
        {
          claimed: summary.claimed,
          exhausted: summary.exhausted,
          batchErrors,
          step: 'process_batch_alert',
        },
      );
    }

    this.logger.log('Completed WhatsApp delivery batch processing', {
      ...summary,
      step: 'process_batch_complete',
    });

    return summary;
  }

  /**
   * Purges `EXHAUSTED` tracker rows older than `exhaustedRetentionDays`
   * so the table does not grow unbounded over time.
   */
  private async purgeExpiredExhaustedRows(now: Date): Promise<void> {
    if (this.exhaustedRetentionDays <= 0) {
      return;
    }

    const cutoff = new Date(
      now.getTime() - this.exhaustedRetentionDays * 24 * 60 * 60 * 1000,
    );

    try {
      const deleted = await this.prisma.whatsAppDeliveryTracker.deleteMany({
        where: {
          status: WhatsAppDeliveryStatus.EXHAUSTED,
          updatedAt: { lt: cutoff },
        },
      });

      if (deleted.count > 0) {
        this.logger.log('Purged expired EXHAUSTED WhatsApp delivery trackers', {
          purgedCount: deleted.count,
          retentionDays: this.exhaustedRetentionDays,
          step: 'purge_exhausted_trackers',
        });
      }
    } catch (error) {
      this.logger.warn(
        'Failed to purge expired EXHAUSTED WhatsApp delivery trackers',
        {
          retentionDays: this.exhaustedRetentionDays,
          step: 'purge_exhausted_trackers_error',
          err: serializeError(error),
        },
      );
    }
  }

  /**
   * Recovers trackers stuck in `PROCESSING` longer than `PROCESSING_LEASE_TIMEOUT_MS`
   * (e.g. from a crashed Cloud Run worker), routing rows with a `providerMessageId` back
   * to `AWAITING_STATUS` and unsent rows to `PENDING_RETRY`.
   *
   * @param now - Reference timestamp for lease expiry comparison and rescheduled `nextActionAt`.
   */
  private async recoverStaleProcessingLeases(now: Date): Promise<void> {
    const staleThreshold = new Date(
      now.getTime() - PROCESSING_LEASE_TIMEOUT_MS,
    );

    const [recoveredStatus, recoveredRetry] = await Promise.all([
      this.prisma.whatsAppDeliveryTracker.updateMany({
        where: {
          status: WhatsAppDeliveryStatus.PROCESSING,
          lockedAt: { lt: staleThreshold },
          providerMessageId: { not: null },
        },
        data: {
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          lockedAt: null,
          nextActionAt: now,
        },
      }),
      this.prisma.whatsAppDeliveryTracker.updateMany({
        where: {
          status: WhatsAppDeliveryStatus.PROCESSING,
          lockedAt: { lt: staleThreshold },
          providerMessageId: null,
        },
        data: {
          status: WhatsAppDeliveryStatus.PENDING_RETRY,
          lockedAt: null,
          nextActionAt: now,
        },
      }),
    ]);

    const totalRecovered = recoveredStatus.count + recoveredRetry.count;
    if (totalRecovered > 0) {
      this.logger.warn('Recovered stale WhatsApp PROCESSING leases', {
        totalRecovered,
        recoveredStatusCount: recoveredStatus.count,
        recoveredRetryCount: recoveredRetry.count,
        step: 'recover_stale_leases',
      });
    }
  }

  /**
   * Atomically claims up to `batchSize` due `AWAITING_STATUS` and `PENDING_RETRY` rows by
   * transitioning them to `PROCESSING` with a fresh `lockedAt` lease inside a transaction.
   *
   * @param now - Current reference timestamp; rows due within `DUE_GRACE_WINDOW_MS` are eligible.
   * @returns Claimed tracker snapshots ready for concurrent status-check or retry execution.
   */
  private async claimDueRows(now: Date): Promise<WhatsAppDeliveryTracker[]> {
    const dueThreshold = new Date(now.getTime() + DUE_GRACE_WINDOW_MS);

    return this.prisma.$transaction(async (tx) => {
      const candidates = await tx.whatsAppDeliveryTracker.findMany({
        where: {
          status: {
            in: [
              WhatsAppDeliveryStatus.AWAITING_STATUS,
              WhatsAppDeliveryStatus.PENDING_RETRY,
            ],
          },
          nextActionAt: { lte: dueThreshold },
        },
        orderBy: { nextActionAt: 'asc' },
        take: this.batchSize,
      });

      if (candidates.length === 0) {
        return [];
      }

      const candidateIds = candidates.map((row) => row.id);
      const updated = await tx.whatsAppDeliveryTracker.updateMany({
        where: {
          id: { in: candidateIds },
          status: {
            in: [
              WhatsAppDeliveryStatus.AWAITING_STATUS,
              WhatsAppDeliveryStatus.PENDING_RETRY,
            ],
          },
        },
        data: {
          status: WhatsAppDeliveryStatus.PROCESSING,
          lockedAt: now,
        },
      });

      if (updated.count === candidates.length) {
        return candidates;
      }

      // If another worker raced and claimed a subset, return only the rows this worker locked
      if (updated.count === 0) {
        return [];
      }

      return tx.whatsAppDeliveryTracker.findMany({
        where: {
          id: { in: candidateIds },
          status: WhatsAppDeliveryStatus.PROCESSING,
          lockedAt: now,
        },
        orderBy: { nextActionAt: 'asc' },
      });
    });
  }

  private async processSingleRow(
    row: WhatsAppDeliveryTracker,
  ): Promise<RowOutcome> {
    if (row.providerMessageId && row.lastSentAt) {
      return this.handleAwaitingStatusRow(row);
    }

    return this.handlePendingRetryRow(row);
  }

  /**
   * Polls LiteApp for delivery status of an `AWAITING_STATUS` message: deletes the tracker
   * on `delivered`/`read`, schedules exponential backoff on Meta `131049` (or marks `EXHAUSTED`),
   * reschedules pending checks up to the `statusMaxAgeHours` cutoff, or exhausts terminal errors.
   *
   * @param row - Claimed tracker record with a non-null `providerMessageId`.
   * @returns Outcome counter for batch telemetry.
   */
  private async handleAwaitingStatusRow(
    row: WhatsAppDeliveryTracker,
  ): Promise<RowOutcome> {
    const now = DateUtil.now();
    const messageId = row.providerMessageId;
    if (!messageId) {
      await this.markExhausted(
        row.id,
        'missing_message_id',
        'Tracker in AWAITING_STATUS has no providerMessageId',
      );
      return 'exhausted';
    }

    const statusResult = await this.whatsAppAdapter.getStatus(messageId);

    switch (statusResult.outcome) {
      case 'delivered': {
        await this.deleteTracker(row.id);
        this.logger.log(
          'WhatsApp delivery confirmed; deleted tracking record',
          {
            trackerId: row.id,
            messageId,
            deliveryStatus: statusResult.status,
            retryCount: row.retryCount,
            step: 'status_delivered',
          },
        );
        return 'delivered';
      }

      case 'failed': {
        const errorCode =
          statusResult.errorCode !== undefined
            ? String(statusResult.errorCode)
            : 'unknown_failure';
        const errorMessage = this.truncateErrorMessage(
          statusResult.errorTitle ??
            statusResult.errorDetails ??
            'WhatsApp message delivery failed',
        );

        if (statusResult.errorCode === META_MARKETING_CAP_ERROR_CODE) {
          const delayHours = this.retryDelaysHours[row.retryCount];
          if (delayHours === undefined) {
            await this.markExhausted(row.id, errorCode, errorMessage);
            this.logger.warn(
              'WhatsApp 131049 retries exhausted; marking row EXHAUSTED',
              {
                trackerId: row.id,
                messageId,
                retryCount: row.retryCount,
                step: 'retries_exhausted',
              },
            );
            return 'exhausted';
          }

          const nextActionAt = new Date(
            now.getTime() + delayHours * 60 * 60 * 1000,
          );
          await this.prisma.whatsAppDeliveryTracker.update({
            where: { id: row.id },
            data: {
              status: WhatsAppDeliveryStatus.PENDING_RETRY,
              providerMessageId: null,
              lastSentAt: null,
              nextActionAt,
              lockedAt: null,
              lastErrorCode: errorCode,
              lastErrorMessage: errorMessage,
            },
          });

          this.logger.log(
            'WhatsApp delivery blocked by 131049; scheduled backoff retry',
            {
              trackerId: row.id,
              messageId,
              retryCount: row.retryCount,
              delayHours,
              nextActionAt: nextActionAt.toISOString(),
              step: 'schedule_131049_retry',
            },
          );
          return 'scheduledRetry';
        }

        await this.markExhausted(row.id, errorCode, errorMessage);
        this.logger.warn(
          'WhatsApp delivery failed with non-retryable Meta status code; marking EXHAUSTED',
          {
            trackerId: row.id,
            messageId,
            errorCode,
            step: 'status_permanent_failure',
          },
        );
        return 'exhausted';
      }

      case 'pending': {
        const sentAtMs = (row.lastSentAt ?? row.createdAt).getTime();
        const maxAgeMs = this.statusMaxAgeHours * 60 * 60 * 1000;
        if (now.getTime() - sentAtMs >= maxAgeMs) {
          await this.markExhausted(
            row.id,
            'status_timeout_24h',
            `No final delivery status received within ${this.statusMaxAgeHours}h`,
          );
          this.logger.warn(
            'WhatsApp status check exceeded 24h cutoff; marking EXHAUSTED without resending',
            {
              trackerId: row.id,
              messageId,
              lastStatus: statusResult.status,
              step: 'status_timeout',
            },
          );
          return 'exhausted';
        }

        const nextCheckCount = row.statusCheckCount + 1;
        const delayMs =
          nextCheckCount === 1
            ? SECOND_STATUS_CHECK_DELAY_MS
            : SUBSEQUENT_STATUS_CHECK_DELAY_MS;
        const nextActionAt = new Date(now.getTime() + delayMs);

        await this.prisma.whatsAppDeliveryTracker.update({
          where: { id: row.id },
          data: {
            status: WhatsAppDeliveryStatus.AWAITING_STATUS,
            statusCheckCount: nextCheckCount,
            nextActionAt,
            lockedAt: null,
          },
        });
        return 'pendingStatus';
      }

      case 'terminal_error': {
        await this.markExhausted(
          row.id,
          statusResult.errorCode ?? 'status_terminal_error',
          this.truncateErrorMessage(statusResult.errorMessage),
        );
        return 'exhausted';
      }
    }
  }

  /**
   * Processes a due `PENDING_RETRY` tracker: verifies retry eligibility (consent, non-deleted,
   * not superseded/acknowledged), decrypts contact/params, resends via `whatsAppAdapter`,
   * transitions accepted sends to `AWAITING_STATUS`, and delegates errors to `handleRetrySendError`.
   *
   * @param row - Claimed tracker record scheduled for resend.
   * @returns Outcome counter (`delivered`, `skippedStale`, `resent`, `scheduledRetry`, or `exhausted`).
   */
  private async handlePendingRetryRow(
    row: WhatsAppDeliveryTracker,
  ): Promise<RowOutcome> {
    const now = DateUtil.now();

    const isStillValid = await this.eligibilityService.isRetryStillRelevant(
      row,
      now,
    );
    if (!isStillValid) {
      await this.deleteTracker(row.id);
      this.logger.log(
        'Dropped stale WhatsApp retry before resend (opt-out, deleted, acknowledged, or superseded)',
        {
          trackerId: row.id,
          notificationType: row.notificationType,
          retryCount: row.retryCount,
          step: 'drop_stale_retry',
        },
      );
      return 'skippedStale';
    }

    const decrypted = await this.decryptPayload(row);
    if (!decrypted) {
      await this.markExhausted(
        row.id,
        'decryption_failed',
        'Failed to decrypt recipient phone or template parameters',
      );
      return 'exhausted';
    }

    const isTransientMetaRetry =
      row.lastErrorCode !== null &&
      TRANSIENT_META_SEND_ERROR_CODES.has(Number(row.lastErrorCode));

    try {
      const sendResult = await this.whatsAppAdapter.send({
        to: decrypted.phone,
        template: row.template,
        language: row.language,
        params: decrypted.params,
      });

      if (sendResult.final) {
        await this.deleteTracker(row.id);
        return 'delivered';
      }

      if (!sendResult.messageId) {
        await this.markExhausted(
          row.id,
          'missing_message_id',
          'Retry send returned 200 without messageId',
        );
        return 'exhausted';
      }

      const nextRetryCount = isTransientMetaRetry
        ? row.retryCount
        : row.retryCount + 1;

      await this.prisma.whatsAppDeliveryTracker.update({
        where: { id: row.id },
        data: {
          status: WhatsAppDeliveryStatus.AWAITING_STATUS,
          providerMessageId: sendResult.messageId,
          lastSentAt: now,
          statusCheckCount: 0,
          retryCount: nextRetryCount,
          nextActionAt: new Date(now.getTime() + INITIAL_STATUS_CHECK_DELAY_MS),
          lockedAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      this.logger.log(
        'Re-sent WhatsApp message; awaiting status confirmation',
        {
          trackerId: row.id,
          notificationType: row.notificationType,
          retryCount: nextRetryCount,
          messageId: sendResult.messageId,
          step: 'retry_accepted',
        },
      );
      return 'resent';
    } catch (error) {
      return this.handleRetrySendError(row, error, now);
    }
  }

  /**
   * Classifies send exceptions on retry attempts: allows one short `TRANSIENT_META` retry,
   * schedules backoff via `retryDelaysHours` on `RATE_LIMIT` (429), and marks permanent or
   * exhausted errors as `EXHAUSTED`.
   *
   * @param row - Tracker row whose resend attempt threw.
   * @param error - Caught `WhatsAppSendError` or unexpected runtime error.
   * @param now - Reference timestamp for computing `nextActionAt`.
   * @returns `scheduledRetry` or `exhausted` outcome counter.
   */
  private async handleRetrySendError(
    row: WhatsAppDeliveryTracker,
    error: unknown,
    now: Date,
  ): Promise<RowOutcome> {
    if (error instanceof WhatsAppSendError) {
      const errorCode = error.errorCode ?? 'send_failed';
      const errorMessage = this.truncateErrorMessage(error.message);

      if (error.retryKind === 'TRANSIENT_META' && !row.transientRetryUsed) {
        const nextActionAt = new Date(
          now.getTime() + this.transientSendRetryMinutes * 60 * 1000,
        );
        await this.prisma.whatsAppDeliveryTracker.update({
          where: { id: row.id },
          data: {
            status: WhatsAppDeliveryStatus.PENDING_RETRY,
            transientRetryUsed: true,
            nextActionAt,
            lockedAt: null,
            lastErrorCode: errorCode,
            lastErrorMessage: errorMessage,
          },
        });
        return 'scheduledRetry';
      }

      if (error.retryKind === 'RATE_LIMIT') {
        const nextRetryCount = row.retryCount + 1;
        const delayHours = this.retryDelaysHours[nextRetryCount];
        if (delayHours === undefined) {
          await this.markExhausted(row.id, errorCode, errorMessage);
          return 'exhausted';
        }

        const nextActionAt = new Date(
          now.getTime() + delayHours * 60 * 60 * 1000,
        );
        await this.prisma.whatsAppDeliveryTracker.update({
          where: { id: row.id },
          data: {
            status: WhatsAppDeliveryStatus.PENDING_RETRY,
            retryCount: nextRetryCount,
            nextActionAt,
            lockedAt: null,
            lastErrorCode: errorCode,
            lastErrorMessage: errorMessage,
          },
        });
        return 'scheduledRetry';
      }

      await this.markExhausted(row.id, errorCode, errorMessage);
      return 'exhausted';
    }

    await this.markExhausted(
      row.id,
      'unexpected_send_error',
      this.truncateErrorMessage(
        error instanceof Error ? error.message : String(error),
      ),
    );
    return 'exhausted';
  }

  /**
   * Encrypts recipient phone and template parameters with AES-GCM and computes the normalized
   * lookup hash so no plaintext PII rests in `WhatsAppDeliveryTracker`.
   *
   * @param to - Recipient phone number.
   * @param params - Optional template parameters map to encrypt as JSON.
   * @returns Ciphertexts and deterministic `recipientPhoneHash`.
   */
  private async encryptPayload(
    to: string,
    params?: Record<string, unknown>,
  ): Promise<{
    recipientPhoneEncrypted: string;
    recipientPhoneHash: Uint8Array;
    paramsEncrypted: string | null;
  }> {
    const [recipientPhoneEncrypted, recipientPhoneHash, paramsEncrypted] =
      await Promise.all([
        this.identityCryptoService.encryptText(
          to,
          CRYPTO_AAD.WHATSAPP_TRACKER_PHONE,
        ),
        this.computePhoneHash(to),
        params !== undefined
          ? this.identityCryptoService.encryptText(
              JSON.stringify(params),
              CRYPTO_AAD.WHATSAPP_TRACKER_PARAMS,
            )
          : Promise.resolve(null),
      ]);

    return {
      recipientPhoneEncrypted,
      recipientPhoneHash,
      paramsEncrypted,
    };
  }

  /**
   * Decrypts `recipientPhoneEncrypted` and optional template `paramsEncrypted` JSON from a
   * tracker row, returning `null` if decryption fails or yields an empty phone number.
   *
   * @param row - Tracker database record holding encrypted contact and parameter payloads.
   * @returns Decrypted E.164 phone number and template parameter map, or `null` on failure.
   */
  private async decryptPayload(row: WhatsAppDeliveryTracker): Promise<{
    phone: string;
    params?: Record<string, unknown>;
  } | null> {
    try {
      const [phone, paramsJson] = await Promise.all([
        this.identityCryptoService.decryptText(
          row.recipientPhoneEncrypted,
          CRYPTO_AAD.WHATSAPP_TRACKER_PHONE,
        ),
        row.paramsEncrypted
          ? this.identityCryptoService.decryptText(
              row.paramsEncrypted,
              CRYPTO_AAD.WHATSAPP_TRACKER_PARAMS,
            )
          : Promise.resolve(null),
      ]);

      if (!phone || phone.trim() === '') {
        return null;
      }

      let params: Record<string, unknown> | undefined;
      if (paramsJson) {
        params = JSON.parse(paramsJson) as Record<string, unknown>;
      }

      return { phone, params };
    } catch (error) {
      this.logger.error('Failed to decrypt WhatsApp delivery tracker payload', {
        trackerId: row.id,
        step: 'decrypt_tracker_payload',
        err: serializeError(error),
      });
      return null;
    }
  }

  private async computePhoneHash(phone: string): Promise<Uint8Array> {
    const normalized = normalizeIdentityValue(phone, IdentityType.PHONE);
    return this.identityCryptoService.computeHash(normalized);
  }

  private async deleteTracker(id: string): Promise<void> {
    await this.prisma.whatsAppDeliveryTracker.deleteMany({
      where: { id },
    });
  }

  private async markExhausted(
    id: string,
    lastErrorCode: string,
    lastErrorMessage: string,
  ): Promise<void> {
    await this.prisma.whatsAppDeliveryTracker.update({
      where: { id },
      data: {
        status: WhatsAppDeliveryStatus.EXHAUSTED,
        lockedAt: null,
        lastErrorCode: lastErrorCode.slice(0, 64),
        lastErrorMessage: this.truncateErrorMessage(lastErrorMessage),
      },
    });
  }

  private parseRetryDelaysHours(raw?: string): number[] {
    if (!raw || raw.trim() === '') {
      return DEFAULT_RETRY_DELAYS_HOURS;
    }

    const parsed = raw
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((num) => Number.isFinite(num) && num > 0);

    return parsed.length > 0 ? parsed : DEFAULT_RETRY_DELAYS_HOURS;
  }

  /**
   * Masks digit sequences resembling phone numbers in error strings and truncates to
   * `MAX_ERROR_MESSAGE_LENGTH` before persisting to PostgreSQL.
   *
   * @param message - Raw provider or HTTP error message.
   * @returns Sanitized, bounded error summary safe for storage and logs.
   */
  private truncateErrorMessage(message: string): string {
    if (!message) {
      return '';
    }
    const sanitized = message.replace(/\+?\d{7,15}/g, '***');
    return sanitized.length > MAX_ERROR_MESSAGE_LENGTH
      ? `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`
      : sanitized;
  }
}
