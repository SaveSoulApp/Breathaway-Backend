import { Injectable } from '@nestjs/common';
import { IdentityType, LikeStatus } from '@prisma/client';

import { serializeError } from '@common/utils/error.utils';
import { normalizeIdentityValue } from '@common/utils/identity.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';
import { IdentityAlreadyClaimedException } from '@modules/identities/application/exceptions';
import { IdentitiesService } from '@modules/identities/identities.service';
import { InstagramService } from '@modules/instagram/instagram.service';
import { buildActiveLikeFilter } from '@modules/likes/likes.types';
import {
  LikeSummary,
  MatchResolverService,
} from '@modules/match-resolver/match-resolver.service';
import { NotificationCategory } from '@modules/notifications/enums/notification-category.enum';
import { NotificationChannel } from '@modules/notifications/enums/notification-channel.enum';
import { NotificationPriority } from '@modules/notifications/enums/notification-priority.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';
import { NotificationsService } from '@modules/notifications/notifications.service';
import { OneTimePasswordsService } from '@modules/one-time-passwords/one-time-passwords.service';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PubSubListener } from '@modules/pubsub/pubsub.decorator';
import { SocialidentitiesService } from '@modules/social-identities/social-identities.service';

import { InstagramVerificationResponseGenerator } from './utils/instagram-verification-response-generator.util';

/**
 * Reacts to identity-related Pub/Sub events and executes the multi-step workflows
 * that verify, link, and resolve matches for user identities.
 *
 * All entry points are Pub/Sub listeners — there are no direct service-to-service
 * calls into this class. The two primary flows are:
 *   1. Instagram OTP verification: validates an OTP received via DM, links the
 *      sender's Instagram account to the BreathAway user, fires an automated DM reply,
 *      and dispatches a push notification.
 *   2. Identity claimed: after any identity is claimed, retroactively resolves all
 *      pending likes that targeted the newly owned identity, completing deferred matches.
 */
@Injectable()
export class IdentityWorkflowsService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly oneTimePasswordsService: OneTimePasswordsService,
    private readonly socialidentitiesService: SocialidentitiesService,
    private readonly identitiesService: IdentitiesService,
    private readonly instagramService: InstagramService,
    private readonly notificationsService: NotificationsService,
    private readonly matchResolverService: MatchResolverService,
  ) {
    super(logger);
  }

  /**
   * Processes an Instagram OTP received via DM to verify and claim the sender's
   * Instagram identity on behalf of the BreathAway user who initiated the flow.
   *
   * Sequence:
   * 1. Resolves the Instagram sender via `SocialidentitiesService.verifyInstagramIdentity`.
   * 2. Verifies and consumes the OTP via `OneTimePasswordsService.verifyAndConsumeOtp`.
   * 3. Validates the sender handle against Redis `getPendingInstagramHandle(userId)` (sending
   *    a mismatch DM + push notification and aborting if they differ).
   * 4. Claims or creates the canonical `Identity` (catching `IdentityAlreadyClaimedException`
   *    to notify the user via conflict DM + push).
   * 5. Sends an automated confirmation DM via `InstagramService.sendDirectMessage` and fires
   *    a verification push notification (notification/DM failures are logged and swallowed so
   *    they do not invalidate a completed identity claim).
   *
   * @param data - Event payload containing the extracted OTP, Instagram sender ID,
   *               and the message timestamp.
   * @param messageId - Pub/Sub message ID used for tracing across log entries.
   */
  @PubSubListener(PubSubEvent.INSTAGRAM_OTP_RECEIVED)
  async handleInstagramOtpReceived(
    data: { otp: string; senderId: string; timestamp: string },
    messageId: string,
  ): Promise<void> {
    const { otp: extractedOtp, senderId } = data;
    const ctx = { messageId, senderId };

    this.logger.info('Received Instagram OTP event', { ...ctx, step: 'init' });

    try {
      this.logger.debug('Fetching Instagram social identity', {
        ...ctx,
        step: 'fetch_social_identity',
      });
      const identity =
        await this.socialidentitiesService.verifyInstagramIdentity(
          null,
          senderId,
        );

      this.logger.debug('Verifying extracted OTP', {
        ...ctx,
        step: 'verify_otp',
      });
      // Note: verifyAndConsumeOtp automatically handles hashing the OTP
      const userId =
        await this.oneTimePasswordsService.verifyAndConsumeOtp(extractedOtp);

      const resolvedCtx = { ...ctx, userId };

      this.emitAuditLog({
        actionType: AuditActionType.SOCIAL_IDENTITY_VERIFIED,
        userId,
        metadata: {
          platform: 'instagram',
          maskedPlatformId: senderId,
        },
      });

      const username = identity.username;

      if (username) {
        const expectedHandle =
          await this.identitiesService.getPendingInstagramHandle(userId);

        if (expectedHandle) {
          const normalizedExpected = normalizeIdentityValue(
            expectedHandle,
            IdentityType.INSTAGRAM,
          );
          const normalizedActual = normalizeIdentityValue(
            username,
            IdentityType.INSTAGRAM,
          );

          if (normalizedExpected !== normalizedActual) {
            this.logger.warn(
              'Instagram handle mismatch between pending intent and DM sender',
              {
                ...resolvedCtx,
                step: 'handle_mismatch',
                expected: normalizedExpected,
                actual: normalizedActual,
              },
            );

            await this.identitiesService.clearPendingInstagramHandle(userId);

            this.notificationsService
              .dispatch({
                userIds: [userId],
                channels: [NotificationChannel.PUSH],
                title: 'Instagram Verification Failed',
                body: `The Instagram account you messaged from (@${username}) does not match the handle you entered (@${expectedHandle}).`,
                type: NotificationType.SYSTEM_ALERT,
                category: NotificationCategory.SECURITY,
                priority: NotificationPriority.HIGH,
              })
              .catch((err) => {
                this.logger.error(
                  'Failed to dispatch handle mismatch notification',
                  {
                    ...resolvedCtx,
                    step: 'notify_mismatch',
                    err: serializeError(err),
                  },
                );
              });

            return;
          }
        }

        this.logger.debug(
          'Instagram identity found, claiming/linking identity',
          {
            ...resolvedCtx,
            step: 'claim_identity',
          },
        );
        try {
          await this.identitiesService.claimOrCreateIdentity(
            IdentityType.INSTAGRAM,
            username,
            senderId,
            userId,
          );
          await this.identitiesService.clearPendingInstagramHandle(userId);
        } catch (claimError) {
          if (claimError instanceof IdentityAlreadyClaimedException) {
            await this.identitiesService.clearPendingInstagramHandle(userId);
            this.logger.warn(
              'Instagram handle already verified by another account',
              {
                ...resolvedCtx,
                step: 'claim_identity_conflict',
              },
            );

            this.instagramService
              .sendDirectMessage(
                senderId,
                `The Instagram account @${username} is already linked to another Breathaway account.`,
              )
              .catch((err) => {
                this.logger.error(
                  'Failed to send Instagram conflict reply DM',
                  {
                    ...resolvedCtx,
                    step: 'send_instagram_conflict_reply',
                    err: serializeError(err),
                  },
                );
              });

            this.notificationsService
              .dispatch({
                userIds: [userId],
                channels: [NotificationChannel.PUSH],
                title: 'Instagram Verification Failed',
                body: `The Instagram account (@${username}) is already linked to another account.`,
                type: NotificationType.SYSTEM_ALERT,
                category: NotificationCategory.SECURITY,
                priority: NotificationPriority.HIGH,
              })
              .catch((err) => {
                this.logger.error(
                  'Failed to dispatch identity conflict notification',
                  {
                    ...resolvedCtx,
                    step: 'notify_conflict',
                    err: serializeError(err),
                  },
                );
              });

            return;
          }
          throw claimError;
        }
        this.logger.event(LOG_EVENT.INSTAGRAM_IDENTITY_LINKED, {
          ...resolvedCtx,
        });

        const replyText =
          InstagramVerificationResponseGenerator.generateSuccessMessage(
            username,
          );
        this.instagramService
          .sendDirectMessage(senderId, replyText)
          .catch((err) => {
            this.logger.error(
              'Failed to send Instagram verification confirmation DM',
              {
                ...resolvedCtx,
                step: 'send_instagram_reply',
                err: serializeError(err),
              },
            );
          });

        this.notificationsService
          .dispatch({
            userIds: [userId],
            channels: [NotificationChannel.PUSH],
            title: 'Instagram Connected',
            body: `Your Instagram identity (${username}) has been successfully linked to your account.`,
            type: NotificationType.SYSTEM_ALERT,
            category: NotificationCategory.SECURITY,
            priority: NotificationPriority.HIGH,
          })
          .catch((err) => {
            this.logger.error(
              'Failed to dispatch identity claimed notification',
              {
                ...resolvedCtx,
                step: 'notify',
                err: serializeError(err),
              },
            );
          });
      } else {
        this.logger.warn(
          'Could not extract a valid username from Instagram identity payload',
          { ...resolvedCtx, step: 'claim_identity' },
        );
      }
    } catch (error) {
      this.logger.error('Error during OTP verification flow', {
        ...ctx,
        step: 'verify_otp',
        err: serializeError(error),
      });
    }
  }

  /**
   * Handles the `identity.claimed` Pub/Sub event.
   *
   * Finds all still-actionable likes that targeted one of the newly-owned
   * identities and attempts match resolution for each. Ownership is resolved
   * at query time via the live `Identity → userId` join, so no data migration
   * is required before match processing can begin.
   */
  @PubSubListener(PubSubEvent.IDENTITY_CLAIMED)
  async handleIdentityClaimed(
    data: { userId: string },
    messageId: string,
  ): Promise<void> {
    const { userId } = data;
    const ctx = { messageId, userId };

    this.logger.info('Processing identity claimed event', {
      ...ctx,
      step: 'init',
    });

    const userIdentities = await this.prisma.identity.findMany({
      where: { userId, deletedAt: null },
      select: { id: true },
    });

    if (userIdentities.length === 0) {
      this.logger.debug(
        'No active identities found, skipping match resolution',
        { ...ctx, step: 'resolve_likes' },
      );
      return;
    }

    const identityIds = userIdentities.map((i) => i.id);

    await this.resolveUnclaimedLikes(userId, identityIds, messageId);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Runs match resolution against every like that is still actionable:
   * `PENDING`, not soft-deleted, and not yet expired.
   *
   * The filter on `targetIdentityId` is sufficient to scope results to the
   * claiming user — no `targetUserId` filter is needed because that column
   * no longer exists.
   */
  private async resolveUnclaimedLikes(
    userId: string,
    identityIds: string[],
    messageId: string,
  ): Promise<void> {
    const ctx = {
      messageId,
      userId,
      identityIdsCount: identityIds.length,
    };

    const actionableLikes = await this.prisma.like.findMany({
      where: {
        targetIdentityId: { in: identityIds },
        status: LikeStatus.PENDING,
        deletedAt: null,
        ...buildActiveLikeFilter(),
      },
      select: {
        id: true,
        senderUserId: true,
        targetIdentityId: true,
        intent: true,
        status: true,
        targetIdentity: { select: { userId: true, isVerified: true } },
      },
    });

    if (actionableLikes.length === 0) {
      this.logger.debug('No actionable likes to resolve', {
        ...ctx,
        step: 'resolve_likes',
      });
      return;
    }

    this.logger.debug('Running match resolution for actionable likes', {
      ...ctx,
      step: 'resolve_likes',
      count: actionableLikes.length,
    });

    // resolveFromLike is already idempotent: it suppresses P2002 race conditions,
    // validates intent compatibility, and checks blocks internally.
    await Promise.allSettled(
      actionableLikes.map((like) =>
        this.matchResolverService
          .resolveFromLike(like as LikeSummary)
          .catch((err: Error) => {
            this.logger.error('resolveFromLike failed for Like', {
              ...ctx,
              step: 'resolve_likes',
              likeId: like.id,
              err: serializeError(err),
            });
          }),
      ),
    );

    this.logger.event(LOG_EVENT.MATCH_RESOLUTION_COMPLETED, {
      ...ctx,
    });
  }
}
