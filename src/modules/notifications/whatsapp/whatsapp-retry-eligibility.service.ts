import { Injectable } from '@nestjs/common';
import {
  IdentityType,
  LikeStatus,
  MatchStatus,
  WhatsAppDeliveryStatus,
  type WhatsAppDeliveryTracker,
} from '@prisma/client';

import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';

import { NotificationType } from '../enums/notification-type.enum';

/**
 * Evaluates whether a queued WhatsApp retry is still relevant and consented
 * before re-attempting delivery against LiteApp.
 */
@Injectable()
export class WhatsAppRetryEligibilityService extends BaseService {
  constructor(
    loggerService: LoggerService,
    private readonly prisma: PrismaService,
  ) {
    super(loggerService);
  }

  /**
   * Re-checks consent, account status, newer notifications, and domain entity state
   * (`Like` / `Match` / `UserSession`) before resending a queued retry.
   */
  async isRetryStillRelevant(
    row: WhatsAppDeliveryTracker,
    now: Date,
  ): Promise<boolean> {
    const [recipientCheck, newerTracker] = await Promise.all([
      this.resolveRecipientConsent(row),
      this.hasNewerSupersedingTracker(row),
    ]);

    if (!recipientCheck.allowed || newerTracker) {
      return false;
    }

    if (row.referenceType === 'LIKE' && row.referenceId) {
      const [like, openedAppAfterSend] = await Promise.all([
        this.prisma.like.findUnique({
          where: { id: row.referenceId },
          select: {
            status: true,
            deletedAt: true,
            expiresAt: true,
          },
        }),
        recipientCheck.resolvedUserId
          ? this.hasSessionActivityAfter(
              recipientCheck.resolvedUserId,
              row.createdAt,
            )
          : Promise.resolve(false),
      ]);

      if (
        !like ||
        like.deletedAt !== null ||
        like.status !== LikeStatus.PENDING ||
        (like.expiresAt !== null && like.expiresAt <= now) ||
        openedAppAfterSend
      ) {
        return false;
      }
    }

    if (row.referenceType === 'MATCH' && row.referenceId) {
      const match = await this.prisma.match.findUnique({
        where: { id: row.referenceId },
        select: {
          status: true,
          deletedAt: true,
          userOneId: true,
          userTwoId: true,
          userOneAcknowledgedAt: true,
          userTwoAcknowledgedAt: true,
        },
      });

      if (
        !match ||
        match.deletedAt !== null ||
        match.status !== MatchStatus.ACTIVE
      ) {
        return false;
      }

      const resolvedUserId = recipientCheck.resolvedUserId;
      if (
        resolvedUserId &&
        ((resolvedUserId === match.userOneId &&
          match.userOneAcknowledgedAt !== null) ||
          (resolvedUserId === match.userTwoId &&
            match.userTwoAcknowledgedAt !== null))
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Resolves whether WhatsApp notifications are still permitted for the tracker's recipient
   * by checking explicit `row.userId` preferences or falling back to a claimed `PHONE` identity.
   * Unclaimed recipients remain allowed by default.
   *
   * @param row - Delivery tracker row to check consent for.
   * @returns `{ allowed, resolvedUserId }` where `allowed` is `false` for deleted or opted-out users.
   */
  private async resolveRecipientConsent(
    row: WhatsAppDeliveryTracker,
  ): Promise<{ allowed: boolean; resolvedUserId: string | null }> {
    if (row.userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: row.userId },
        select: {
          deletedAt: true,
          notificationPreference: {
            select: { whatsappEnabled: true },
          },
        },
      });
      if (!user || user.deletedAt !== null) {
        return { allowed: false, resolvedUserId: row.userId };
      }
      if (
        user.notificationPreference &&
        !user.notificationPreference.whatsappEnabled
      ) {
        return { allowed: false, resolvedUserId: row.userId };
      }
      return { allowed: true, resolvedUserId: row.userId };
    }

    const claimedIdentity = await this.prisma.identity.findFirst({
      where: {
        type: IdentityType.PHONE,
        publicValueHash: Buffer.from(row.recipientPhoneHash),
        deletedAt: null,
        userId: { not: null },
      },
      select: {
        userId: true,
        user: {
          select: {
            deletedAt: true,
            notificationPreference: {
              select: { whatsappEnabled: true },
            },
          },
        },
      },
    });

    if (claimedIdentity?.user) {
      if (claimedIdentity.user.deletedAt !== null) {
        return { allowed: false, resolvedUserId: claimedIdentity.userId };
      }
      if (
        claimedIdentity.user.notificationPreference &&
        !claimedIdentity.user.notificationPreference.whatsappEnabled
      ) {
        return { allowed: false, resolvedUserId: claimedIdentity.userId };
      }
      return { allowed: true, resolvedUserId: claimedIdentity.userId };
    }

    return { allowed: true, resolvedUserId: null };
  }

  /**
   * Checks whether a newer non-`EXHAUSTED` tracker of the same type—or a higher-priority
   * `NEW_MATCH` tracker—has already been created for this recipient, making the older retry obsolete.
   *
   * @param row - Older tracker row being evaluated before resend.
   * @returns `true` if a superseding active tracker exists.
   */
  private async hasNewerSupersedingTracker(
    row: WhatsAppDeliveryTracker,
  ): Promise<boolean> {
    const newerTracker = await this.prisma.whatsAppDeliveryTracker.findFirst({
      where: {
        id: { not: row.id },
        recipientPhoneHash: Buffer.from(row.recipientPhoneHash),
        createdAt: { gt: row.createdAt },
        status: { not: WhatsAppDeliveryStatus.EXHAUSTED },
        OR: [
          { notificationType: row.notificationType },
          { notificationType: NotificationType.NEW_MATCH },
        ],
      },
      select: { id: true },
    });

    return Boolean(newerTracker);
  }

  private async hasSessionActivityAfter(
    userId: string,
    since: Date,
  ): Promise<boolean> {
    const recentSession = await this.prisma.userSession.findFirst({
      where: {
        userId,
        revokedAt: null,
        updatedAt: { gt: since },
      },
      select: { id: true },
    });
    return Boolean(recentSession);
  }
}
