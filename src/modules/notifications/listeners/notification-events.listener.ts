import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { IdentityType, DisputeStatus, DisputeType } from '@prisma/client';
import {
  CountryCode,
  getCountryCallingCode,
  parsePhoneNumberWithError,
} from 'libphonenumber-js';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { CryptoUtils } from '@core/crypto/crypto.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { USER_WELCOME_EVENT, UserWelcomeEvent } from '@modules/auth/events';
import {
  CHAT_MESSAGE_SENT_EVENT,
  ChatMessageSentEvent,
} from '@modules/chats/events';
import {
  CREDIT_BUNDLE_EXPIRING_EVENT,
  CREDITS_PURCHASED_EVENT,
  CREDITS_USED_EVENT,
  CreditBundleExpiringEvent,
  CreditsPurchasedEvent,
  CreditsUsedEvent,
} from '@modules/credits/events';
import { DEVICE_ADDED_EVENT, DeviceAddedEvent } from '@modules/devices/events';
import {
  EMAIL_VERIFICATION_REQUESTED_EVENT,
  EmailVerificationRequestedEvent,
  IDENTITY_ADDED_EVENT,
  IDENTITY_REMOVED_EVENT,
  IdentityAddedEvent,
  IdentityRemovedEvent,
} from '@modules/identities/events';
import {
  INSTAGRAM_IDENTITY_LINKED_EVENT,
  INSTAGRAM_VERIFICATION_FAILED_EVENT,
  InstagramIdentityLinkedEvent,
  InstagramVerificationFailedEvent,
} from '@modules/identity-workflows/events';
import {
  LIKE_SENT_EVENT,
  LIKE_WITHDRAWN_EVENT,
  LikeSentEvent,
  LikeWithdrawnEvent,
} from '@modules/likes/events';
import {
  LIKES_EXPIRED_EVENT,
  LikesExpiredEvent,
} from '@modules/maintenance/events';
import {
  MATCH_CREATED_EVENT,
  MatchCreatedEvent,
} from '@modules/match-resolver/events';
import {
  LEGAL_POLICY_UPDATED_EVENT,
  LegalPolicyUpdatedEvent,
} from '@modules/legal/events';
import {
  PAYMENT_DISPUTE_RESOLVED_EVENT,
  PAYMENT_DISPUTED_EVENT,
  PAYMENT_REFUNDED_EVENT,
  PaymentDisputedEvent,
  PaymentDisputeResolvedEvent,
  PaymentRefundedEvent,
} from '@modules/payments/events';
import { internalAmountToMajorDecimal } from '@modules/payments/utils/currency-units.utils';
import { PreferencesService } from '@modules/preferences/preferences.service';
import {
  DSAR_EXPORT_COMPLETED_EVENT,
  DsarExportCompletedEvent,
} from '@modules/users/events';

import { EmailService } from '../email/email.service';
import { EmailType } from '../enums/email-type.enum';
import { NotificationCategory } from '../enums/notification-category.enum';
import { NotificationChannel } from '../enums/notification-channel.enum';
import { NotificationPriority } from '../enums/notification-priority.enum';
import { NotificationType } from '../enums/notification-type.enum';
import { NotificationsService } from '../notifications.service';
import { WhatsAppProviderService } from '../providers/whatsapp.provider.service';

/**
 * Central event listener that subscribes to domain events and dispatches notifications.
 *
 * Decouples domain services (Devices, Likes, Identities, Auth, Credits, MatchResolver, Maintenance)
 * from notification channel orchestration and user profile resolution.
 */
@Injectable()
export class NotificationEventsListener extends BaseService {
  private cachedCallingCodes?: string[];

  constructor(
    loggerService: LoggerService,
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly configService: ConfigService,
    private readonly preferencesService: PreferencesService,
    private readonly whatsAppProvider: WhatsAppProviderService,
    private readonly emailService: EmailService,
  ) {
    super(loggerService);
  }

  /**
   * Resolves and decrypts the user's first name from UserProfile for greeting copy.
   */
  private async resolveUserFirstName(userId: string): Promise<string> {
    try {
      const profile = await this.prisma.userProfile.findUnique({
        where: { userId },
        select: { firstName: true },
      });
      if (!profile?.firstName) {
        return '';
      }
      const decrypted = await this.identityCryptoService.decryptText(
        profile.firstName,
        CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      );
      return decrypted ?? '';
    } catch {
      return '';
    }
  }

  @OnEvent(DEVICE_ADDED_EVENT, { async: true })
  async handleDeviceAdded(event: DeviceAddedEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.DEVICE_ADDED,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
        link: '/settings/devices',
        payload: {
          name,
          platform: event.platform,
          deviceId: event.deviceId ?? '',
          appVersion: event.appVersion ?? '',
          addedAt: DateUtil.now().toUTCString(),
          link: '/settings/devices',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch DEVICE_ADDED notification', {
        userId: event.userId,
        step: 'handle_device_added_event',
        err: serializeError(err),
      });
    }
  }

  /**
   * Handles `like.sent` asynchronously: dispatches confirmation notifications (Email + Push)
   * to the sender, and conditionally triggers an anonymous recipient WhatsApp notification
   * subject to opt-in, regional `+91` gating, and anti-spam cooldown checks.
   *
   * @param event - `LikeSentEvent` emitted after like persistence.
   */
  @OnEvent(LIKE_SENT_EVENT, { async: true })
  async handleLikeSent(event: LikeSentEvent): Promise<void> {
    // 1. Dispatch sender confirmation (EMAIL, PUSH)
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.LIKE_SENT,
        category: NotificationCategory.SOCIAL,
        link: '/likes',
        payload: {
          name,
          targetMaskedValue: event.targetMaskedValue,
          targetLabel: event.targetLabel ?? null,
          intent: event.intent,
          expiresAt: event.expiresAt
            ? event.expiresAt.toISOString().slice(0, 10)
            : '',
          link: '/likes',
          notifyRecipientAnonymously: event.notifyRecipientAnonymously ?? true,
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch LIKE_SENT notification to sender', {
        userId: event.userId,
        step: 'handle_like_sent_sender_event',
        err: serializeError(err),
      });
    }

    // 2. Dispatch recipient WhatsApp notification (if enabled, phone is +91, cooldown buffer passed)
    try {
      await this.dispatchRecipientWhatsAppLikeNotification(event);
    } catch (err) {
      this.logger.error(
        'Failed to dispatch recipient WhatsApp like notification',
        {
          senderUserId: event.userId,
          targetIdentityId: event.targetIdentityId,
          step: 'handle_like_sent_recipient_whatsapp',
          err: serializeError(err),
        },
      );
    }
  }

  /**
   * Dispatches a WhatsApp notification to the recipient of a like when eligible:
   * 1. Sender opted in (or defaulted) to notifying recipient anonymously (notifyRecipientAnonymously is true).
   * 2. Like did not result in an immediate reciprocal match.
   * 3. Enabled via WHATSAPP_LIKE_NOTIFICATION_ENABLED configuration boolean.
   * 4. Target identity is of type PHONE.
   * 5. Recipient phone number is in allow-listed country codes (e.g. +91).
   * 6. Recipient has not opted out of WhatsApp (if registered).
   * 7. Cooldown buffer ("celebrity problem" rate limit) is not active for the recipient.
   */
  private async dispatchRecipientWhatsAppLikeNotification(
    event: LikeSentEvent,
  ): Promise<void> {
    if (!event.notifyRecipientAnonymously) {
      this.logger.debug(
        'Sender opted out of notifying recipient anonymously; skipping WhatsApp like notification',
        {
          senderUserId: event.userId,
          targetIdentityId: event.targetIdentityId,
          step: 'skip_sender_opt_out',
        },
      );
      return;
    }

    if (event.isMatched) {
      this.logger.debug(
        'Like resulted in an immediate reciprocal match; skipping LIKE_RECEIVED WhatsApp notification to avoid duplicate alert and buffer consumption',
        {
          senderUserId: event.userId,
          targetIdentityId: event.targetIdentityId,
          step: 'skip_matched_like',
        },
      );
      return;
    }

    const isEnabled = this.configService.get<boolean>(
      'WHATSAPP_LIKE_NOTIFICATION_ENABLED',
      false,
    );

    if (!isEnabled) {
      this.logger.debug(
        'WhatsApp like notification is disabled via configuration',
        {
          senderUserId: event.userId,
          targetIdentityId: event.targetIdentityId,
          step: 'whatsapp_like_disabled',
        },
      );
      return;
    }

    if (!event.targetIdentityId) {
      this.logger.debug(
        'Cannot dispatch recipient WhatsApp notification: missing targetIdentityId in event',
        {
          senderUserId: event.userId,
          step: 'missing_target_identity_id',
        },
      );
      return;
    }

    const targetIdentity = await this.prisma.identity.findFirst({
      where: { id: event.targetIdentityId, deletedAt: null },
      select: {
        id: true,
        type: true,
        userId: true,
        publicValueHash: true,
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
        user: {
          select: {
            profile: {
              select: {
                firstName: true,
              },
            },
          },
        },
      },
    });

    if (!targetIdentity) {
      this.logger.warn(
        'Target identity for like notification not found in database',
        {
          targetIdentityId: event.targetIdentityId,
          step: 'target_identity_not_found',
        },
      );
      return;
    }

    if (targetIdentity.type !== IdentityType.PHONE) {
      this.logger.debug(
        'Target identity is not of type PHONE, skipping WhatsApp notification',
        {
          targetIdentityId: targetIdentity.id,
          identityType: targetIdentity.type,
          step: 'skip_non_phone',
        },
      );
      return;
    }

    // Decrypt phone number
    let rawPhone: string | null = null;
    try {
      rawPhone = await this.identityCryptoService.decryptPublicValue({
        publicValueCiphertext: targetIdentity.publicValueCiphertext,
        publicValueIv: targetIdentity.publicValueIv,
        publicValueTag: targetIdentity.publicValueTag,
        publicValueWrappedKey: targetIdentity.publicValueWrappedKey,
        publicValueKeyId: targetIdentity.publicValueKeyId,
      });
    } catch (err) {
      this.logger.error(
        'Failed to decrypt recipient phone number for WhatsApp like notification',
        {
          targetIdentityId: targetIdentity.id,
          step: 'decrypt_phone_failed',
          err: serializeError(err),
        },
      );
      return;
    }

    const allowedCallingCodes = this.getAllowListedCountryCallingCodes();
    const recipientPhone = this.extractAllowListedPhone(
      rawPhone,
      allowedCallingCodes,
    );
    if (!recipientPhone) {
      this.logger.debug(
        'Recipient phone is not in allow-listed country codes, skipping WhatsApp notification',
        {
          targetIdentityId: targetIdentity.id,
          allowedCallingCodes,
          step: 'skip_disallowed_country_code',
        },
      );
      return;
    }

    // Skip notification if an active block exists between sender and target user
    if (targetIdentity.userId) {
      const activeBlock = await this.prisma.block.findFirst({
        where: {
          deletedAt: null,
          OR: [
            {
              blockerUserId: event.userId,
              blockedUserId: targetIdentity.userId,
            },
            {
              blockerUserId: targetIdentity.userId,
              blockedUserId: event.userId,
            },
          ],
        },
        select: { id: true },
      });

      if (activeBlock) {
        this.logger.debug(
          'Active block exists between sender and target user; skipping WhatsApp like notification',
          {
            senderUserId: event.userId,
            targetUserId: targetIdentity.userId,
            targetIdentityId: targetIdentity.id,
            step: 'skip_blocked_users',
          },
        );
        return;
      }

      const preferences = await this.preferencesService.getPreferences(
        targetIdentity.userId,
      );
      if (!preferences.whatsappEnabled) {
        this.logger.debug(
          'Recipient user has WhatsApp notifications disabled in preferences',
          {
            targetUserId: targetIdentity.userId,
            step: 'skip_preference_disabled',
          },
        );
        return;
      }
    }

    // Resolve recipient name if available
    let recipientFirstName: string | undefined;
    if (targetIdentity.user?.profile?.firstName) {
      try {
        const decryptedName = await this.identityCryptoService.decryptText(
          targetIdentity.user.profile.firstName,
          CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
        );
        if (decryptedName && decryptedName.trim().length > 0) {
          recipientFirstName = decryptedName.trim();
        }
      } catch {
        // Fallback to undefined if decryption fails
      }
    }

    const bufferDays =
      this.configService.get<number>(
        'WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS',
      ) || 7;
    const bufferTtlSeconds = bufferDays * 24 * 60 * 60;
    const dedupKey = `whatsapp:like_buffer:${CryptoUtils.toHex(targetIdentity.publicValueHash)}`;

    const senderMaskedHint = event.senderMaskedHint?.trim() || null;

    if (senderMaskedHint) {
      this.logger.debug(
        'Dispatching WhatsApp like notification with masked identity hint',
        {
          senderUserId: event.userId,
          targetIdentityId: event.targetIdentityId,
          likeId: event.likeId,
          step: 'whatsapp_like_hint_dispatch',
        },
      );

      await this.whatsAppProvider.sendDirectPhone({
        to: recipientPhone.phoneDigits,
        type: NotificationType.LIKE_RECEIVED_WITH_HINT,
        params: {
          ...(recipientFirstName ? { name: recipientFirstName } : {}),
          maskedHint: senderMaskedHint,
          ...(event.senderHintIdentityType
            ? { hintIdentityType: event.senderHintIdentityType }
            : {}),
        },
        dedupKey,
        dedupTtlSeconds: bufferTtlSeconds,
        userId: targetIdentity.userId,
        referenceType: event.likeId ? 'LIKE' : undefined,
        referenceId: event.likeId,
      });
      return;
    }

    await this.whatsAppProvider.sendDirectPhone({
      to: recipientPhone.phoneDigits,
      type: NotificationType.LIKE_RECEIVED,
      params: recipientFirstName ? { name: recipientFirstName } : undefined,
      dedupKey,
      dedupTtlSeconds: bufferTtlSeconds,
      userId: targetIdentity.userId,
      referenceType: event.likeId ? 'LIKE' : undefined,
      referenceId: event.likeId,
    });
  }

  /**
   * Retrieves and parses the allow-listed country calling codes for WhatsApp like notifications.
   *
   * Memoizes parsed digits in memory to avoid parsing JSON and resolving ISO codes on every event.
   * Supports JSON arrays (e.g. '["+91", "+65"]'), comma-separated strings (e.g. '+91, +65' or 'IN, SG'),
   * or direct array input. Converts ISO-2 country codes or +calling codes into digits-only calling codes.
   */
  private getAllowListedCountryCallingCodes(): string[] {
    if (this.cachedCallingCodes) {
      return this.cachedCallingCodes;
    }

    const raw = this.configService.get<string | string[]>(
      'WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES',
      '["+91"]',
    );

    this.cachedCallingCodes = this.parseCallingCodes(raw);
    return this.cachedCallingCodes;
  }

  /**
   * Parses raw configuration input into normalized digits-only country calling codes.
   */
  private parseCallingCodes(raw: string | string[] | undefined): string[] {
    let rawList: string[] = [];
    if (Array.isArray(raw)) {
      rawList = raw.map(String);
    } else if (typeof raw === 'string' && raw.trim().length > 0) {
      const trimmed = raw.trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            rawList = parsed.map(String);
          }
        } catch {
          rawList = [trimmed];
        }
      } else {
        rawList = trimmed.split(',').map((item) => item.trim());
      }
    }

    if (rawList.length === 0) {
      rawList = ['+91'];
    }

    const callingCodes: string[] = [];
    for (const entry of rawList) {
      const cleaned = entry.trim();
      if (!cleaned) continue;

      // Handle ISO 3166-1 alpha-2 code (e.g. 'IN', 'SG')
      if (/^[A-Za-z]{2}$/.test(cleaned)) {
        try {
          const code = getCountryCallingCode(
            cleaned.toUpperCase() as CountryCode,
          );
          if (code && !callingCodes.includes(code)) {
            callingCodes.push(code);
          }
          continue;
        } catch {
          // not a recognized ISO code, fall through
        }
      }

      // Strip leading '+' and non-digit characters (e.g. '+91' -> '91')
      const digitsOnly = cleaned.replace(/\D/g, '');
      if (digitsOnly && !callingCodes.includes(digitsOnly)) {
        callingCodes.push(digitsOnly);
      }
    }

    return callingCodes.length > 0 ? callingCodes : ['91'];
  }

  /**
   * Validates whether a decrypted phone string matches one of the allow-listed country calling codes
   * and extracts normalized digits.
   */
  private extractAllowListedPhone(
    rawPhone: string | null,
    allowedCallingCodes: string[],
  ): { phoneDigits: string; e164Formatted: string } | null {
    if (!rawPhone || rawPhone.trim() === '') return null;

    const trimmed = rawPhone.trim();
    try {
      const candidate = trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
      const parsed = parsePhoneNumberWithError(candidate);
      if (
        parsed.isValid() &&
        allowedCallingCodes.includes(parsed.countryCallingCode)
      ) {
        const phoneDigits = `${parsed.countryCallingCode}${parsed.nationalNumber}`;
        return {
          phoneDigits,
          e164Formatted: `+${phoneDigits}`,
        };
      }
    } catch {
      // libphonenumber parsing failed, fall back to prefix digits inspection
    }

    const digitsOnly = trimmed.replace(/\D/g, '');
    for (const code of allowedCallingCodes) {
      if (digitsOnly.startsWith(code) && digitsOnly.length >= code.length + 7) {
        return {
          phoneDigits: digitsOnly,
          e164Formatted: `+${digitsOnly}`,
        };
      }
    }

    return null;
  }

  @OnEvent(LIKE_WITHDRAWN_EVENT, { async: true })
  async handleLikeWithdrawn(event: LikeWithdrawnEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.LIKE_WITHDRAWN,
        category: NotificationCategory.SOCIAL,
        link: '/likes',
        payload: {
          name,
          targetMaskedValue: event.targetMaskedValue,
          targetLabel: event.targetLabel ?? null,
          withdrawnAt: DateUtil.now().toUTCString(),
          link: '/likes',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch LIKE_WITHDRAWN notification', {
        userId: event.userId,
        step: 'handle_like_withdrawn_event',
        err: serializeError(err),
      });
    }
  }

  /**
   * Handles `match.created` asynchronously: resolves participant first names and target
   * identities in parallel, then dispatches mutual-match notifications across In-App, Push,
   * Email, and WhatsApp for both users without letting identity lookup failures block delivery.
   *
   * @param event - `MatchCreatedEvent` containing both matched user IDs and match metadata.
   */
  @OnEvent(MATCH_CREATED_EVENT, { async: true })
  async handleMatchCreated(event: MatchCreatedEvent): Promise<void> {
    try {
      const [profiles, match] = await Promise.all([
        this.prisma.userProfile.findMany({
          where: { userId: { in: [event.userOneId, event.userTwoId] } },
          select: { userId: true, firstName: true },
        }),
        this.prisma.match
          .findUnique({
            where: { id: event.matchId },
            select: {
              likeOne: {
                select: {
                  targetIdentity: {
                    select: {
                      type: true,
                      publicValueCiphertext: true,
                      publicValueIv: true,
                      publicValueTag: true,
                      publicValueWrappedKey: true,
                      publicValueKeyId: true,
                    },
                  },
                },
              },
              likeTwo: {
                select: {
                  targetIdentity: {
                    select: {
                      type: true,
                      publicValueCiphertext: true,
                      publicValueIv: true,
                      publicValueTag: true,
                      publicValueWrappedKey: true,
                      publicValueKeyId: true,
                    },
                  },
                },
              },
            },
          })
          .catch((matchErr) => {
            this.logger.warn(
              'Failed to fetch match target identities for notification',
              {
                matchId: event.matchId,
                step: 'fetch_match_identities_failed',
                err: serializeError(matchErr),
              },
            );
            return null;
          }),
      ]);

      const profileOne = profiles.find((p) => p.userId === event.userOneId);
      const profileTwo = profiles.find((p) => p.userId === event.userTwoId);

      const [decryptedOne, decryptedTwo, targetOneIdentity, targetTwoIdentity] =
        await Promise.all([
          profileOne?.firstName
            ? this.identityCryptoService.decryptText(
                profileOne.firstName,
                CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
              )
            : Promise.resolve(null),
          profileTwo?.firstName
            ? this.identityCryptoService.decryptText(
                profileTwo.firstName,
                CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
              )
            : Promise.resolve(null),
          match?.likeOne?.targetIdentity
            ? this.decryptAndFormatIdentity(match.likeOne.targetIdentity)
            : Promise.resolve(null),
          match?.likeTwo?.targetIdentity
            ? this.decryptAndFormatIdentity(match.likeTwo.targetIdentity)
            : Promise.resolve(null),
        ]);

      const userOneName = decryptedOne?.trim() || '';
      const userTwoName = decryptedTwo?.trim() || '';

      const userOneDisplayName =
        event.likeOneLabel && event.likeOneLabel.trim() !== ''
          ? event.likeOneLabel.trim()
          : targetOneIdentity || userTwoName;
      const userTwoDisplayName =
        event.likeTwoLabel && event.likeTwoLabel.trim() !== ''
          ? event.likeTwoLabel.trim()
          : targetTwoIdentity || userOneName;

      const matchRoute = `/matches/${event.matchId}`;

      // Dispatch for User One
      await this.notificationsService.dispatch({
        channels: [
          NotificationChannel.PUSH,
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
        ],
        userIds: [event.userOneId],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
        priority: NotificationPriority.HIGH,
        link: matchRoute,
        payload: {
          name: userOneName,
          matchName: userOneDisplayName,
          matchId: event.matchId,
          chatUrl: matchRoute,
          link: matchRoute,
        },
      });

      // Dispatch for User Two
      await this.notificationsService.dispatch({
        channels: [
          NotificationChannel.PUSH,
          NotificationChannel.EMAIL,
          NotificationChannel.WHATSAPP,
        ],
        userIds: [event.userTwoId],
        type: NotificationType.NEW_MATCH,
        category: NotificationCategory.SOCIAL,
        priority: NotificationPriority.HIGH,
        link: matchRoute,
        payload: {
          name: userTwoName,
          matchName: userTwoDisplayName,
          matchId: event.matchId,
          chatUrl: matchRoute,
          link: matchRoute,
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch match notifications', {
        matchId: event.matchId,
        userOneId: event.userOneId,
        userTwoId: event.userTwoId,
        step: 'handle_match_created_event',
        err: serializeError(err),
      });
    }
  }

  private async decryptAndFormatIdentity(identity: {
    type: IdentityType;
    publicValueCiphertext: Uint8Array;
    publicValueIv: Uint8Array;
    publicValueTag: Uint8Array;
    publicValueWrappedKey: Uint8Array;
    publicValueKeyId: string;
  }): Promise<string | null> {
    try {
      const rawValue = await this.identityCryptoService.decryptPublicValue({
        publicValueCiphertext: Buffer.from(identity.publicValueCiphertext),
        publicValueIv: Buffer.from(identity.publicValueIv),
        publicValueTag: Buffer.from(identity.publicValueTag),
        publicValueWrappedKey: Buffer.from(identity.publicValueWrappedKey),
        publicValueKeyId: identity.publicValueKeyId,
      });

      if (!rawValue) return null;

      const trimmed = rawValue.trim();
      switch (identity.type) {
        case IdentityType.INSTAGRAM:
        case IdentityType.TWITTER:
          return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
        case IdentityType.PHONE:
          return trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
        default:
          return trimmed;
      }
    } catch (err) {
      this.logger.warn('Failed to decrypt match target identity', {
        step: 'decrypt_target_identity_failed',
        identityType: identity.type,
        err: serializeError(err),
      });
      return null;
    }
  }

  @OnEvent(EMAIL_VERIFICATION_REQUESTED_EVENT, { async: true })
  async handleEmailVerificationRequested(
    event: EmailVerificationRequestedEvent,
  ): Promise<void> {
    const ctx = {
      userId: event.userId,
      event: EMAIL_VERIFICATION_REQUESTED_EVENT,
    };
    this.logger.log('Processing email verification requested event', {
      ...ctx,
      step: 'init',
    });

    try {
      const name = await this.resolveUserFirstName(event.userId);
      const expiresInMinutes = Math.max(
        1,
        Math.round(event.expiresInSeconds / 60),
      );

      await this.emailService.sendDirect({
        to: event.email,
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: {
          name,
          otp: event.otp,
          expiresInMinutes,
        },
      });

      this.logger.debug('Email verification OTP dispatched', {
        ...ctx,
        step: 'email_dispatched',
      });
    } catch (err) {
      this.logger.error('Failed to dispatch email verification OTP', {
        ...ctx,
        step: 'dispatch_error',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(IDENTITY_ADDED_EVENT, { async: true })
  async handleIdentityAdded(event: IdentityAddedEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.IDENTITY_ADDED,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
        link: '/settings/identities',
        payload: {
          name,
          identityType: event.identityType,
          maskedValue: event.maskedValue,
          addedAt: DateUtil.now().toUTCString(),
          isVerified: event.isVerified,
          link: '/settings/identities',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch IDENTITY_ADDED notification', {
        userId: event.userId,
        identityType: event.identityType,
        step: 'handle_identity_added_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(IDENTITY_REMOVED_EVENT, { async: true })
  async handleIdentityRemoved(event: IdentityRemovedEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.IDENTITY_REMOVED,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
        link: '/settings/identities',
        payload: {
          name,
          identityType: event.identityType,
          maskedValue: event.maskedValue,
          removedAt: DateUtil.now().toUTCString(),
          link: '/settings/identities',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch IDENTITY_REMOVED notification', {
        userId: event.userId,
        identityType: event.identityType,
        step: 'handle_identity_removed_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(USER_WELCOME_EVENT, { async: true })
  async handleUserWelcome(event: UserWelcomeEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
        userIds: [event.userId],
        type: NotificationType.WELCOME,
        category: NotificationCategory.SYSTEM,
        link: '/explore',
        payload: {
          name,
          link: '/explore',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch WELCOME notification', {
        userId: event.userId,
        step: 'handle_user_welcome_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(CREDITS_PURCHASED_EVENT, { async: true })
  async handleCreditsPurchased(event: CreditsPurchasedEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.CREDITS_PURCHASED,
        category: NotificationCategory.BILLING,
        link: '/credits',
        payload: {
          name,
          creditsAdded: Math.abs(event.amount),
          creditBalance: event.balance,
          transactionId: event.referenceId ?? '',
          expiresAt: event.expiresAt
            ? event.expiresAt.toISOString().slice(0, 10)
            : '',
          link: '/credits',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch CREDITS_PURCHASED notification', {
        userId: event.userId,
        step: 'handle_credits_purchased_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(CREDITS_USED_EVENT, { async: true })
  async handleCreditsUsed(event: CreditsUsedEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.CREDITS_USED,
        category: NotificationCategory.BILLING,
        link: '/credits',
        payload: {
          name,
          creditsUsed: event.amount,
          creditBalance: event.balance,
          usedAt: DateUtil.now().toUTCString(),
          link: '/credits',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch CREDITS_USED notification', {
        userId: event.userId,
        step: 'handle_credits_used_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(LIKES_EXPIRED_EVENT, { async: true })
  async handleLikesExpired(event: LikesExpiredEvent): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.LIKES_EXPIRED,
        category: NotificationCategory.REMINDER,
        link: '/likes',
        payload: {
          name,
          count: event.count,
          expiryDate: event.expiryDate,
          link: '/likes',
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch LIKES_EXPIRED notification', {
        userId: event.userId,
        step: 'handle_likes_expired_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(CREDIT_BUNDLE_EXPIRING_EVENT, { async: true })
  async handleCreditBundleExpiring(
    event: CreditBundleExpiringEvent,
  ): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.BUNDLE_EXPIRY_WARNING,
        category: NotificationCategory.REMINDER,
        link: '/credits',
        payload: {
          name,
          count: event.count,
          expiryDate: event.expiryDate,
          daysRemaining: event.daysRemaining,
          urgency: event.urgency,
          isUrgent: event.isUrgent,
          link: '/credits',
        },
      });
    } catch (err) {
      this.logger.error(
        'Failed to dispatch BUNDLE_EXPIRY_WARNING notification',
        {
          userId: event.userId,
          step: 'handle_credit_bundle_expiring_event',
          err: serializeError(err),
        },
      );
    }
  }

  @OnEvent(CHAT_MESSAGE_SENT_EVENT, { async: true })
  async handleChatMessageSent(event: ChatMessageSentEvent): Promise<void> {
    try {
      const [recipientName, senderName] = await Promise.all([
        this.resolveUserFirstName(event.recipientId),
        this.resolveUserFirstName(event.senderId),
      ]);

      const messagePreview =
        event.content.length > 80
          ? `${event.content.slice(0, 77)}...`
          : event.content;

      const link = `/matches/${event.matchId}`;

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.PUSH],
        userIds: [event.recipientId],
        type: NotificationType.NEW_MESSAGE,
        category: NotificationCategory.SOCIAL,
        priority: NotificationPriority.HIGH,
        link,
        payload: {
          name: recipientName,
          senderName: senderName || 'Someone',
          messagePreview,
          roomId: event.roomId,
          matchId: event.matchId,
          chatUrl: link,
          link,
        },
      });
    } catch (err) {
      this.logger.error('Failed to dispatch NEW_MESSAGE notification', {
        roomId: event.roomId,
        senderId: event.senderId,
        recipientId: event.recipientId,
        step: 'handle_chat_message_sent_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(DSAR_EXPORT_COMPLETED_EVENT, { async: true })
  async handleDsarExportCompleted(
    event: DsarExportCompletedEvent,
  ): Promise<void> {
    try {
      const name = await this.resolveUserFirstName(event.userId);

      await this.notificationsService.dispatch({
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        userIds: [event.userId],
        type: NotificationType.DSAR_EXPORT_READY,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
        link: '/settings/privacy',
        payload: {
          name,
          expiresAt: event.expiresAt.toUTCString(),
          link: '/settings/privacy',
        },
      });

      this.logger.info('Dispatched DSAR export ready notification', {
        userId: event.userId,
        exportId: event.exportId,
        step: 'handle_dsar_export_completed',
      });
    } catch (err: unknown) {
      this.logger.error('Failed to dispatch DSAR export ready notification', {
        userId: event.userId,
        exportId: event.exportId,
        step: 'handle_dsar_export_completed',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(INSTAGRAM_IDENTITY_LINKED_EVENT, { async: true })
  async handleInstagramIdentityLinked(
    event: InstagramIdentityLinkedEvent,
  ): Promise<void> {
    try {
      await this.notificationsService.dispatch({
        userIds: [event.userId],
        channels: [NotificationChannel.PUSH],
        title: 'Instagram Connected',
        body: `Your Instagram identity (@${event.username}) has been successfully linked to your account.`,
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
      });
    } catch (err: unknown) {
      this.logger.error('Failed to dispatch Instagram connected notification', {
        userId: event.userId,
        step: 'handle_instagram_identity_linked',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(INSTAGRAM_VERIFICATION_FAILED_EVENT, { async: true })
  async handleInstagramVerificationFailed(
    event: InstagramVerificationFailedEvent,
  ): Promise<void> {
    const body =
      event.reason === 'HANDLE_MISMATCH'
        ? `The Instagram account you messaged from (@${event.username}) does not match the handle you entered (@${event.expectedHandle ?? ''}).`
        : `The Instagram account (@${event.username}) is already linked to another account.`;

    try {
      await this.notificationsService.dispatch({
        userIds: [event.userId],
        channels: [NotificationChannel.PUSH],
        title: 'Instagram Verification Failed',
        body,
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SECURITY,
        priority: NotificationPriority.HIGH,
      });
    } catch (err: unknown) {
      this.logger.error(
        'Failed to dispatch Instagram verification failed notification',
        {
          userId: event.userId,
          reason: event.reason,
          step: 'handle_instagram_verification_failed',
          err: serializeError(err),
        },
      );
    }
  }

  @OnEvent(LEGAL_POLICY_UPDATED_EVENT, { async: true })
  handleLegalPolicyUpdated(event: LegalPolicyUpdatedEvent): void {
    try {
      this.logger.info(
        'Processing legal policy update event for customer notification broadcast',
        {
          documentType: event.documentType,
          version: event.version,
          effectiveAt: event.effectiveAt.toISOString(),
          requiresReacceptance: event.requiresReacceptance,
          step: 'handle_legal_policy_updated_event',
        },
      );

      // In stateless Cloud Run deployments, a full-user broadcast should be fanned out asynchronously
      // via Cloud Pub/Sub workers rather than an inline loop; currently logs readiness metadata
      // for auditability when a material policy update requires user re-acceptance.
      if (event.requiresReacceptance) {
        this.logger.log(
          'Material legal policy update requiring user re-acceptance broadcast queued',
          {
            documentType: event.documentType,
            version: event.version,
            documentUrl: event.documentUrl,
            step: 'queue_legal_update_broadcast',
          },
        );
      }
    } catch (err: unknown) {
      this.logger.error('Failed to handle legal policy updated event', {
        documentType: event.documentType,
        version: event.version,
        step: 'handle_legal_policy_updated_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(PAYMENT_REFUNDED_EVENT, { async: true })
  async handlePaymentRefunded(event: PaymentRefundedEvent): Promise<void> {
    if (!event.userId) {
      return;
    }
    try {
      const name = await this.resolveUserFirstName(event.userId);
      const majorAmount = internalAmountToMajorDecimal(
        event.amount,
        event.currency,
      );
      const creditNote =
        event.creditsRevoked > 0
          ? ` ${event.creditsRevoked} unspent credit(s) were adjusted from your balance.`
          : '';

      await this.notificationsService.dispatch({
        userIds: [event.userId],
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
        title: event.isFullRefund
          ? 'Payment Refund Processed'
          : 'Partial Refund Processed',
        body: `Your refund of ${event.currency} ${majorAmount} has been processed.${creditNote}`,
        type: NotificationType.PAYMENT_REFUNDED,
        category: NotificationCategory.BILLING,
        priority: NotificationPriority.HIGH,
        link: '/credits',
        payload: {
          name,
          amount: majorAmount,
          currency: event.currency,
          creditsRevoked: event.creditsRevoked,
          orderId: event.orderId,
          link: '/credits',
        },
      });
    } catch (err: unknown) {
      this.logger.error('Failed to dispatch PAYMENT_REFUNDED notification', {
        userId: event.userId,
        orderId: event.orderId,
        refundId: event.refundId,
        step: 'handle_payment_refunded_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(PAYMENT_DISPUTED_EVENT, { async: true })
  async handlePaymentDisputed(event: PaymentDisputedEvent): Promise<void> {
    try {
      // Structured high-visibility log consumed by Cloud Monitoring alerting policies.
      this.logger.event(LOG_EVENT.PAYMENT_DISPUTE_OPS_ALERT, {
        orderId: event.orderId,
        disputeId: event.disputeId,
        gatewayDisputeId: event.gatewayDisputeId,
        disputeType: event.disputeType,
        amount: event.amount,
        currency: event.currency,
        respondBy: event.respondBy?.toISOString() ?? null,
        accountHeld: event.accountHeld,
        creditsRevoked: event.creditsRevoked,
        matchesVoidedCount: event.matchesVoidedCount,
        step: 'payment_dispute_ops_alert',
      });

      // Pre-dispute inquiries do not withdraw funds or suspend accounts; ops alert only.
      if (event.disputeType === DisputeType.INQUIRY) {
        return;
      }

      // Send email (not push, since active sessions/tokens were revoked) when held.
      if (event.userId && event.accountHeld) {
        const name = await this.resolveUserFirstName(event.userId);
        await this.notificationsService.dispatch({
          userIds: [event.userId],
          channels: [NotificationChannel.EMAIL],
          title: 'Account Temporarily Suspended Pending Payment Dispute',
          body: `A payment dispute was opened on your recent ${event.currency} purchase. Your account is temporarily on hold while our team reviews it with your bank. Please contact support if this was unexpected.`,
          type: NotificationType.ACCOUNT_DISPUTE_HOLD,
          category: NotificationCategory.SECURITY,
          priority: NotificationPriority.HIGH,
          payload: {
            name,
            orderId: event.orderId,
            disputeId: event.disputeId,
            gatewayDisputeId: event.gatewayDisputeId,
          },
        });
      }

      // Neutral notification to innocent matched counterparts without exposing billing details.
      if (event.affectedCounterpartUserIds.length > 0) {
        await this.notificationsService.dispatch({
          userIds: event.affectedCounterpartUserIds,
          channels: [NotificationChannel.PUSH],
          title: 'A Match Is No Longer Available',
          body: 'One of your matches is currently unavailable. No action is needed from you.',
          type: NotificationType.MATCH_ENDED_NEUTRAL,
          category: NotificationCategory.SOCIAL,
          priority: NotificationPriority.NORMAL,
          link: '/matches',
        });
      }
    } catch (err: unknown) {
      this.logger.error('Failed to handle PAYMENT_DISPUTED notification', {
        userId: event.userId,
        orderId: event.orderId,
        disputeId: event.disputeId,
        step: 'handle_payment_disputed_event',
        err: serializeError(err),
      });
    }
  }

  @OnEvent(PAYMENT_DISPUTE_RESOLVED_EVENT, { async: true })
  async handlePaymentDisputeResolved(
    event: PaymentDisputeResolvedEvent,
  ): Promise<void> {
    if (!event.userId) {
      return;
    }
    try {
      const name = await this.resolveUserFirstName(event.userId);
      const isWon = event.status === DisputeStatus.WON;

      const body = isWon
        ? `The payment dispute on your order has been resolved in our favor.${event.creditsRestored > 0 ? ` ${event.creditsRestored} credit(s) have been restored.` : ''}${event.accountRestored ? ' Your account is active again—please sign in to continue.' : ''}`
        : 'The payment dispute on your order has been closed in the cardholder/bank favor. Contact support if you have questions.';

      await this.notificationsService.dispatch({
        userIds: [event.userId],
        channels: [NotificationChannel.EMAIL],
        title: isWon ? 'Payment Dispute Resolved' : 'Payment Dispute Closed',
        body,
        type: NotificationType.PAYMENT_DISPUTE_RESOLVED,
        category: NotificationCategory.BILLING,
        priority: NotificationPriority.HIGH,
        payload: {
          name,
          orderId: event.orderId,
          disputeId: event.disputeId,
          status: event.status,
          creditsRestored: event.creditsRestored,
          accountRestored: event.accountRestored,
        },
      });
    } catch (err: unknown) {
      this.logger.error(
        'Failed to dispatch PAYMENT_DISPUTE_RESOLVED notification',
        {
          userId: event.userId,
          orderId: event.orderId,
          disputeId: event.disputeId,
          step: 'handle_payment_dispute_resolved_event',
          err: serializeError(err),
        },
      );
    }
  }
}
