import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Device, DevicePlatform } from '@prisma/client';
import type {
  AndroidConfig,
  ApnsConfig,
  Message,
  MulticastMessage,
  WebpushConfig,
} from 'firebase-admin/messaging';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { FirebaseService } from '@modules/firebase/firebase.service';

import { SendNotificationRequestDto } from '../dto/request/send-notification.request.dto';
import { NotificationPriority } from '../enums/notification-priority.enum';
import { INotificationProvider } from './notification-provider.interface';

export interface FcmPayload {
  notification: {
    title?: string;
    body?: string;
  };
  data: Record<string, string>;
  apns?: ApnsConfig;
  android?: AndroidConfig;
  webpush?: WebpushConfig;
}

/**
 * Firebase Cloud Messaging (FCM) push delivery provider. Partitions target devices
 * by platform (`IOS`, `ANDROID`, `WEB`) and resolved notification ID, sends single or
 * multicast batches, and deactivates permanently invalid registration tokens.
 */
@Injectable()
export class FcmProviderService
  extends BaseService
  implements INotificationProvider
{
  constructor(
    loggerService: LoggerService,
    private readonly firebaseService: FirebaseService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {
    super(loggerService);
  }

  /**
   * Partitions target devices by platform and per-user notification ID, builds platform-specific
   * APNs/Android/WebPush envelopes, and dispatches all batches concurrently via `Promise.allSettled`.
   *
   * @param payloadDto - Notification title, body, category, link, and priority metadata.
   * @param devices - Active user devices containing FCM registration tokens.
   * @param userNotificationIdMap - Optional map of `userId` to persisted in-app `Notification` ID.
   */
  async send(
    payloadDto: SendNotificationRequestDto,
    devices?: Device[],
    userNotificationIdMap?: Map<string, string>,
  ): Promise<void> {
    if (!devices || devices.length === 0) {
      this.logger.warn('No devices provided for FCM push notification', {
        step: 'device_check',
      });
      return;
    }

    const groups = new Map<
      string,
      {
        platform: DevicePlatform;
        notificationId: string;
        tokens: string[];
      }
    >();

    devices.forEach((device) => {
      if (device.token) {
        const resolvedId =
          (device.userId && userNotificationIdMap?.get(device.userId)) ||
          payloadDto.id ||
          DateUtil.now().getTime().toString();
        const key = `${device.platform}:::${resolvedId}`;
        let group = groups.get(key);
        if (!group) {
          group = {
            platform: device.platform,
            notificationId: resolvedId,
            tokens: [],
          };
          groups.set(key, group);
        }
        group.tokens.push(device.token);
      }
    });

    this.logger.debug(
      `Partitioned ${devices.length} devices into ${groups.size} FCM dispatch groups`,
    );

    const promises: Promise<void>[] = [];

    for (const group of groups.values()) {
      let payload: FcmPayload;
      if (group.platform === DevicePlatform.IOS) {
        payload = this.createIosPayload(payloadDto, group.notificationId);
      } else if (group.platform === DevicePlatform.ANDROID) {
        payload = this.createAndroidPayload(payloadDto, group.notificationId);
      } else if (group.platform === DevicePlatform.WEB) {
        payload = this.createWebPayload(payloadDto, group.notificationId);
      } else {
        continue;
      }

      promises.push(this.sendToFcm(group.tokens, payload, group.platform));
    }

    const results = await Promise.allSettled(promises);
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.error(`FCM notification batch ${index} failed`, {
          batchIndex: index,
          step: 'send_batch',
          err: serializeError(result.reason),
        });
      }
    });
  }

  /**
   * Deduplicates device tokens and delivers via FCM (`sendEachForMulticast` for batches,
   * `send` for single tokens), collecting and deactivating permanently unregistered tokens.
   *
   * @param tokens - Raw FCM registration tokens for a homogeneous platform/notification group.
   * @param payload - Platform-tailored FCM message envelope.
   * @param platform - Target `DevicePlatform` (`IOS`, `ANDROID`, or `WEB`).
   */
  private async sendToFcm(
    tokens: string[],
    payload: FcmPayload,
    platform: DevicePlatform,
  ): Promise<void> {
    try {
      const messaging = this.firebaseService.getMessaging();

      // Deduplicate tokens before dispatch
      const uniqueTokens = [...new Set(tokens)];
      if (uniqueTokens.length === 0) {
        return;
      }

      const invalidTokens: string[] = [];

      // For multiple tokens, use sendEachForMulticast for better performance
      if (uniqueTokens.length > 1) {
        const message: MulticastMessage = {
          tokens: uniqueTokens,
          notification: payload.notification,
          data: payload.data,
          apns: platform === DevicePlatform.IOS ? payload.apns : undefined,
          android:
            platform === DevicePlatform.ANDROID ? payload.android : undefined,
          webpush:
            platform === DevicePlatform.WEB ? payload.webpush : undefined,
        };

        const batchResponse = await messaging.sendEachForMulticast(message);
        this.logger.log(
          `FCM multicast sent: ${batchResponse.successCount} succeeded, ${batchResponse.failureCount} failed`,
          {
            platform,
            successCount: batchResponse.successCount,
            failureCount: batchResponse.failureCount,
            step: 'fcm_multicast',
          },
        );

        if (batchResponse.failureCount > 0) {
          batchResponse.responses.forEach((response, index) => {
            if (!response.success) {
              const isInvalid = this.isInvalidTokenError(response.error);
              if (isInvalid) {
                invalidTokens.push(uniqueTokens[index]);
              }

              this.logger.error(
                'FCM multicast: individual token delivery failed',
                {
                  platform,
                  tokenIndex: index,
                  isInvalidToken: isInvalid,
                  step: 'fcm_multicast',
                  err: serializeError(response.error),
                },
              );
            }
          });
        }
      } else {
        // Single token
        const message: Message = {
          token: uniqueTokens[0],
          notification: payload.notification,
          data: payload.data,
          apns: platform === DevicePlatform.IOS ? payload.apns : undefined,
          android:
            platform === DevicePlatform.ANDROID ? payload.android : undefined,
          webpush:
            platform === DevicePlatform.WEB ? payload.webpush : undefined,
        };

        try {
          await messaging.send(message);
          this.logger.event(LOG_EVENT.PUSH_NOTIFICATION_SENT, {
            platform,
          });
        } catch (error) {
          const isInvalid = this.isInvalidTokenError(
            error as { code?: string; message?: string },
          );
          if (isInvalid) {
            invalidTokens.push(uniqueTokens[0]);
          }

          this.logger.error('FCM single token delivery failed', {
            platform,
            isInvalidToken: isInvalid,
            step: 'fcm_single',
            err: serializeError(error),
          });
        }
      }

      if (invalidTokens.length > 0) {
        await this.cleanupInvalidTokens(invalidTokens);
      }
    } catch (error) {
      this.logger.error('FCM send failed', {
        platform,
        step: 'fcm_send',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Identifies permanent FCM token errors (unregistered, invalid token/argument, mismatched
   * credential) so stale device rows can be deactivated without manual intervention.
   *
   * @param error - Firebase Admin messaging error object.
   * @returns `true` if the token is permanently invalid and should be deactivated.
   */
  private isInvalidTokenError(error?: {
    code?: string;
    message?: string;
  }): boolean {
    if (!error) return false;
    const errorCode = error.code ?? '';
    const errorMessage = error.message ?? '';

    return (
      errorCode === 'messaging/registration-token-not-registered' ||
      errorCode === 'messaging/invalid-registration-token' ||
      errorCode === 'messaging/invalid-argument' ||
      errorCode === 'messaging/mismatched-credential' ||
      errorMessage.includes('NotRegistered') ||
      errorMessage.includes('invalid-registration-token') ||
      errorMessage.includes('registration-token-not-registered')
    );
  }

  /**
   * Marks permanently invalid FCM device tokens as inactive (`isActive = false`) in PostgreSQL
   * to prevent repeated delivery failures on future dispatches.
   *
   * @param tokens - Invalid FCM registration tokens flagged by Firebase Admin.
   */
  private async cleanupInvalidTokens(tokens: string[]): Promise<void> {
    try {
      const result = await this.prisma.device.updateMany({
        where: { token: { in: tokens } },
        data: { isActive: false },
      });

      this.logger.warn('Deactivated stale/unregistered FCM device tokens', {
        deactivatedCount: result.count,
        step: 'token_cleanup',
      });
    } catch (error) {
      this.logger.error('Failed to deactivate stale FCM device tokens', {
        step: 'token_cleanup',
        err: serializeError(error),
      });
    }
  }

  /**
   * Builds the base notification/data payload shared across all platforms, stringifying nested
   * values and propagating navigation links into `data.link` and `data.route`.
   */
  private createBasePayload(
    dto: SendNotificationRequestDto,
    notificationId?: string,
  ): FcmPayload {
    const link =
      dto.link ||
      (dto.payload?.link as string | undefined) ||
      (dto.payload?.chatUrl as string | undefined);

    const resolvedId =
      notificationId || dto.id || DateUtil.now().getTime().toString();

    return {
      notification: {
        title: dto.title,
        body: dto.body,
      },
      data: this.convertDataToStrings({
        type: dto.type,
        category: dto.category,
        payload: dto.payload || {},
        id: resolvedId,
        title: dto.title,
        body: dto.body,
        ...(link ? { link, route: link } : {}),
      }),
    };
  }

  /**
   * Wraps the base FCM payload with Apple Push Notification service (`apns`) alert, badge,
   * sound, and `content-available` headers for iOS clients.
   */
  private createIosPayload(
    dto: SendNotificationRequestDto,
    notificationId?: string,
  ): FcmPayload {
    return {
      ...this.createBasePayload(dto, notificationId),
      apns: {
        payload: {
          aps: {
            alert: {
              title: dto.title,
              body: dto.body,
            },
            badge: dto.badge,
            sound: dto.sound,
            'content-available': 1,
          },
        },
      },
    };
  }

  /**
   * Wraps the base FCM payload with Android priority and notification channel (`high_priority`
   * vs `default`) settings.
   */
  private createAndroidPayload(
    dto: SendNotificationRequestDto,
    notificationId?: string,
  ): FcmPayload {
    return {
      ...this.createBasePayload(dto, notificationId),
      android: {
        priority:
          dto.priority === NotificationPriority.HIGH ? 'high' : 'normal',
        notification: {
          channelId:
            dto.priority === NotificationPriority.HIGH
              ? 'high_priority'
              : 'default',
          sound: dto.sound,
        },
      },
    };
  }

  /**
   * Wraps the base FCM payload with Web Push icon and badge URLs derived from `APP_URL` or
   * `WEBPUSH_*` configuration overrides.
   */
  private createWebPayload(
    dto: SendNotificationRequestDto,
    notificationId?: string,
  ): FcmPayload {
    const base = this.createBasePayload(dto, notificationId);
    const baseUrl = this.resolveBaseAppUrl();

    const icon =
      this.configService.get<string>('WEBPUSH_ICON_URL') ||
      `${baseUrl}/icons/notification-192.png`;
    const badge =
      this.configService.get<string>('WEBPUSH_BADGE_URL') ||
      `${baseUrl}/badge.png`;

    return {
      ...base,
      webpush: {
        notification: {
          title: dto.title,
          body: dto.body,
          icon,
          badge,
        },
      },
    };
  }

  private resolveBaseAppUrl(): string {
    return (
      this.configService.get<string>('APP_URL') || 'https://breathaway.app/app'
    ).replace(/\/+$/, '');
  }

  private convertDataToStrings(
    data: Record<string, unknown>,
  ): Record<string, string> {
    const convertedData: Record<string, string> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined && value !== null) {
        convertedData[key] =
          typeof value === 'object'
            ? JSON.stringify(value)
            : String(value as string | number | boolean);
      }
    }
    return convertedData;
  }
}
