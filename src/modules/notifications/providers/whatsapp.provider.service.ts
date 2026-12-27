import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Device } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { maskPhoneNumber } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';

import { SendNotificationRequestDto } from '../dto/request/send-notification.request.dto';
import { NotificationType } from '../enums/notification-type.enum';
import { NotificationRecipientResolverService } from '../recipient/notification-recipient-resolver.service';
import {
  type IWhatsAppAdapter,
  WHATSAPP_ADAPTER_TOKEN,
} from '../whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppDeliveryRetryService } from '../whatsapp/whatsapp-delivery-retry.service';
import { WhatsAppSendError } from '../whatsapp/whatsapp-delivery.errors';
import { WHATSAPP_TEMPLATE_MAP } from '../whatsapp/whatsapp-template.registry';
import { INotificationProvider } from './notification-provider.interface';

/**
 * Service responsible for orchestrating WhatsApp notification dispatch:
 * 1. Resolves recipient user phone numbers via NotificationRecipientResolverService.
 * 2. Deduplicates event dispatches (e.g. per match per recipient) using Redis with in-memory fallback.
 * 3. Maps domain NotificationType to Meta template configurations.
 * 4. Dispatches messages via the configured IWhatsAppAdapter (LiteApp / Meta).
 */
@Injectable()
export class WhatsAppProviderService
  extends BaseService
  implements INotificationProvider
{
  static readonly MAX_IN_MEMORY_KEYS = 5000;
  private readonly inMemorySentKeys = new Map<string, number>();
  private readonly DEDUP_TTL_SECONDS = 24 * 60 * 60; // 24 hours (1 day)

  constructor(
    loggerService: LoggerService,
    private readonly recipientResolver: NotificationRecipientResolverService,
    @Inject(WHATSAPP_ADAPTER_TOKEN)
    private readonly whatsAppAdapter: IWhatsAppAdapter,
    private readonly deliveryRetryService: WhatsAppDeliveryRetryService,
    @Optional()
    private readonly redisService?: RedisService,
  ) {
    super(loggerService);
  }

  /**
   * Dispatches WhatsApp notifications to the provided recipients.
   *
   * @param payloadDto - The notification request payload containing userIds, type, and parameters.
   * @param _devices - Unused by WhatsApp transport.
   * @param _userNotificationIdMap - Unused by WhatsApp transport.
   */
  async send(
    payloadDto: SendNotificationRequestDto,
    _devices?: Device[],
    _userNotificationIdMap?: Map<string, string>,
  ): Promise<void> {
    if (!payloadDto.userIds || payloadDto.userIds.length === 0) {
      return;
    }

    const templateConfig = WHATSAPP_TEMPLATE_MAP[payloadDto.type];
    if (!templateConfig) {
      this.logger.debug(
        'No WhatsApp template mapped for notification type, skipping send',
        {
          notificationType: payloadDto.type,
          userCount: payloadDto.userIds.length,
          step: 'template_lookup',
        },
      );
      return;
    }

    const phoneContactsByUser =
      await this.recipientResolver.resolvePhoneNumbers(payloadDto.userIds);

    if (phoneContactsByUser.size === 0) {
      this.logger.debug(
        'No verified phone numbers found for recipients, skipping WhatsApp send',
        {
          notificationType: payloadDto.type,
          userCount: payloadDto.userIds.length,
          step: 'resolve_phone_numbers',
        },
      );
      return;
    }

    const extraParams = templateConfig.buildPayload
      ? templateConfig.buildPayload(payloadDto.payload ?? {})
      : undefined;

    const matchId =
      (payloadDto.payload?.matchId as string | undefined) ||
      (payloadDto.link?.startsWith('/matches/')
        ? payloadDto.link.replace('/matches/', '')
        : undefined);

    await Promise.allSettled(
      payloadDto.userIds.map(async (userId) => {
        const recipientContact = phoneContactsByUser.get(userId);
        if (!recipientContact) {
          return;
        }

        const dedupKey = matchId
          ? `whatsapp:match:${matchId}:${userId}`
          : undefined;

        if (dedupKey) {
          const isDuplicate = await this.isDuplicateAndMark(dedupKey);
          if (isDuplicate) {
            this.logger.log(
              'Duplicate WhatsApp match notification suppressed for user',
              {
                userId,
                matchId,
                step: 'dedup_check',
              },
            );
            return;
          }
        } else {
          const hasPendingTracker =
            await this.deliveryRetryService.hasActiveTracker(
              recipientContact.phoneDigits,
              payloadDto.type,
            );
          if (hasPendingTracker) {
            this.logger.log(
              'WhatsApp notification suppressed because an active delivery tracker already exists',
              {
                userId,
                notificationType: payloadDto.type,
                step: 'active_tracker_check',
              },
            );
            return;
          }
        }

        try {
          const sendResult = await this.whatsAppAdapter.send({
            to: recipientContact.phoneDigits,
            template: templateConfig.template,
            language: templateConfig.language,
            params: extraParams,
          });

          if (!sendResult.final) {
            await this.deliveryRetryService.recordAcceptedSend({
              to: recipientContact.phoneDigits,
              notificationType: payloadDto.type,
              template: templateConfig.template,
              language: templateConfig.language,
              params: extraParams,
              messageId: sendResult.messageId,
              userId,
              dedupKey,
              referenceType: matchId ? 'MATCH' : undefined,
              referenceId: matchId,
            });
          }

          this.logger.log(
            'WhatsApp notification sent successfully to recipient',
            {
              userId,
              recipient: maskPhoneNumber(recipientContact.phoneDigits),
              notificationType: payloadDto.type,
              template: templateConfig.template,
              messageId: sendResult.messageId,
              step: 'dispatch_success',
            },
          );
        } catch (err) {
          if (
            err instanceof WhatsAppSendError &&
            err.retryKind !== 'PERMANENT'
          ) {
            await this.deliveryRetryService.recordRetryableSendFailure({
              to: recipientContact.phoneDigits,
              notificationType: payloadDto.type,
              template: templateConfig.template,
              language: templateConfig.language,
              params: extraParams,
              userId,
              dedupKey,
              referenceType: matchId ? 'MATCH' : undefined,
              referenceId: matchId,
              error: err,
            });
          }

          // Log and swallow error so WhatsApp failures never block other channels or business transactions
          this.logger.error(
            'Failed to send WhatsApp notification to recipient',
            {
              userId,
              recipient: maskPhoneNumber(recipientContact.phoneDigits),
              notificationType: payloadDto.type,
              template: templateConfig.template,
              step: 'dispatch_failed',
              err: serializeError(err),
            },
          );
        }
      }),
    );
  }

  /**
   * Dispatches a WhatsApp notification directly to a phone number.
   *
   * Resolves template configurations from WHATSAPP_TEMPLATE_MAP, interpolates parameters,
   * enforces deduplication / rate-limiting buffers, and safely handles errors.
   *
   * @param options - Direct phone dispatch parameters
   * @returns boolean - True if the message was dispatched; false if skipped, suppressed, or failed.
   */
  async sendDirectPhone(options: {
    to: string;
    type: NotificationType;
    params?: Record<string, unknown>;
    language?: string;
    dedupKey?: string;
    dedupTtlSeconds?: number;
    userId?: string | null;
    referenceType?: string;
    referenceId?: string;
  }): Promise<boolean> {
    const {
      to,
      type,
      params,
      language = 'en',
      dedupKey,
      dedupTtlSeconds,
      userId,
      referenceType,
      referenceId,
    } = options;

    if (!to || to.trim() === '') {
      this.logger.warn(
        'Cannot send direct WhatsApp message: phone number is empty',
        {
          type,
          step: 'validate_phone',
        },
      );
      return false;
    }

    const templateConfig = WHATSAPP_TEMPLATE_MAP[type];
    if (!templateConfig) {
      this.logger.debug(
        'No WhatsApp template mapped for notification type in direct phone send',
        {
          type,
          step: 'template_lookup',
        },
      );
      return false;
    }

    // Cooldown / deduplication check
    if (dedupKey) {
      const isDuplicate = await this.isDuplicateAndMark(
        dedupKey,
        dedupTtlSeconds,
      );
      if (isDuplicate) {
        this.logger.log(
          'Direct WhatsApp notification suppressed due to active deduplication / cooldown buffer',
          {
            recipient: maskPhoneNumber(to),
            type,
            template: templateConfig.template,
            dedupKey,
            step: 'dedup_check',
          },
        );
        return false;
      }
    }

    const hasPendingTracker = await this.deliveryRetryService.hasActiveTracker(
      to,
      type,
    );
    if (hasPendingTracker) {
      this.logger.log(
        'Direct WhatsApp notification suppressed because an active delivery tracker already exists',
        {
          recipient: maskPhoneNumber(to),
          type,
          template: templateConfig.template,
          step: 'active_tracker_check',
        },
      );
      return false;
    }

    const payloadParams = templateConfig.buildPayload
      ? templateConfig.buildPayload(params ?? {})
      : params;
    const resolvedLanguage = templateConfig.language ?? language;

    try {
      const sendResult = await this.whatsAppAdapter.send({
        to,
        template: templateConfig.template,
        language: resolvedLanguage,
        params: payloadParams,
      });

      if (!sendResult.final) {
        await this.deliveryRetryService.recordAcceptedSend({
          to,
          notificationType: type,
          template: templateConfig.template,
          language: resolvedLanguage,
          params: payloadParams,
          messageId: sendResult.messageId,
          userId,
          dedupKey,
          referenceType,
          referenceId,
        });
      }

      this.logger.log('Direct WhatsApp notification dispatched successfully', {
        recipient: maskPhoneNumber(to),
        type,
        template: templateConfig.template,
        messageId: sendResult.messageId,
        step: 'dispatch_success',
      });
      return true;
    } catch (err) {
      let queuedForRetry = false;
      if (err instanceof WhatsAppSendError && err.retryKind !== 'PERMANENT') {
        queuedForRetry =
          await this.deliveryRetryService.recordRetryableSendFailure({
            to,
            notificationType: type,
            template: templateConfig.template,
            language: resolvedLanguage,
            params: payloadParams,
            userId,
            dedupKey,
            referenceType,
            referenceId,
            error: err,
          });
      }

      // Release dedupKey on permanent failure so subsequent attempts aren't blocked; keep it if queued for retry
      if (dedupKey && !queuedForRetry) {
        await this.releaseDuplicateKey(dedupKey);
      }

      this.logger.error('Failed to send direct WhatsApp notification', {
        recipient: maskPhoneNumber(to),
        type,
        template: templateConfig.template,
        queuedForRetry,
        step: 'dispatch_failed',
        err: serializeError(err),
      });
      return false;
    }
  }

  /**
   * Checks if an idempotency key was already marked sent.
   * If not, marks it as sent with TTL and returns false.
   *
   * Deduplicates idempotency / cooldown keys atomically in Redis (`SET ... EX ... NX`),
   * falling back to a bounded in-memory `Map` (with expired/FIFO pruning) when Redis is unavailable.
   *
   * @param key - Idempotency or cooldown key.
   * @param ttlSeconds - Optional TTL in seconds (defaults to DEDUP_TTL_SECONDS).
   * @returns `true` if already sent (duplicate/suppressed), `false` if new.
   */
  async isDuplicateAndMark(
    key: string,
    ttlSeconds: number = this.DEDUP_TTL_SECONDS,
  ): Promise<boolean> {
    if (this.redisService?.isConfigured) {
      try {
        const result = await this.redisService.set(
          key,
          '1',
          'EX',
          ttlSeconds,
          'NX',
        );
        // If NX was set, result is 'OK' (meaning it was not duplicate)
        return result !== 'OK';
      } catch (err) {
        this.logger.warn(
          'Redis deduplication check failed, falling back to in-memory cache',
          {
            key,
            step: 'redis_dedup_fallback',
            err: serializeError(err),
          },
        );
      }
    }

    // In-memory fallback
    const ttlMs = ttlSeconds * 1000;
    const now = DateUtil.now().getTime();
    const expiresAt = this.inMemorySentKeys.get(key);
    if (expiresAt && now < expiresAt) {
      return true;
    }

    this.pruneInMemoryCache(now);
    this.inMemorySentKeys.set(key, now + ttlMs);
    return false;
  }

  /**
   * Releases an idempotency / cooldown key in case of dispatch failure.
   */
  async releaseDuplicateKey(key: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      try {
        await this.redisService.del(key);
      } catch (err) {
        this.logger.warn(
          'Failed to release Redis deduplication key on failure',
          {
            key,
            step: 'redis_release_error',
            err: serializeError(err),
          },
        );
      }
    }
    this.inMemorySentKeys.delete(key);
  }

  /**
   * Prunes expired keys and enforces a maximum size ceiling on the in-memory cache
   * to prevent memory leaks in stateless containers when Redis is unreachable.
   */
  private pruneInMemoryCache(now: number): void {
    if (
      this.inMemorySentKeys.size < WhatsAppProviderService.MAX_IN_MEMORY_KEYS
    ) {
      return;
    }

    // 1. Evict all expired entries
    for (const [k, expiresAt] of this.inMemorySentKeys.entries()) {
      if (expiresAt <= now) {
        this.inMemorySentKeys.delete(k);
      }
    }

    // 2. If still over capacity after expiry pruning, evict oldest 20% entries (FIFO)
    if (
      this.inMemorySentKeys.size >= WhatsAppProviderService.MAX_IN_MEMORY_KEYS
    ) {
      const keysToEvictCount = Math.floor(
        WhatsAppProviderService.MAX_IN_MEMORY_KEYS * 0.2,
      );
      let evicted = 0;
      for (const k of this.inMemorySentKeys.keys()) {
        if (evicted >= keysToEvictCount) {
          break;
        }
        this.inMemorySentKeys.delete(k);
        evicted++;
      }
    }
  }
}
