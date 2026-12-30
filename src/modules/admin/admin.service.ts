import { Injectable } from '@nestjs/common';
import { AuthCredentialType } from '@prisma/client';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { teardownSoftDeletedUserAccount } from '@infrastructure/database/account-teardown.utils';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';
import { USER_DELETED_EVENT, UserDeletedEvent } from '@modules/profiles/events';

import { AdminUserNotFoundException } from './application/exceptions';
import { TruncateDatabaseRequestDto, TruncateDatabaseResponseDto } from './dto';

export const TRUNCATED_DATABASE_TABLES = [
  'AuthCredential',
  'Block',
  'ChatRoom',
  'ConsentLedger',
  'CreditLedger',
  'Device',
  'DsarExport',
  'Identity',
  'Like',
  'Match',
  'Message',
  'Notification',
  'NotificationPreference',
  'PaymentOrder',
  'SubscriptionEvent',
  'Transaction',
  'User',
  'UserLegalConsent',
  'UserProfile',
  'UserReport',
  'UserSession',
  'UserSubscription',
  'WhatsAppDeliveryTracker',
] as const;

/**
 * Executes privileged administrative operations including full account teardown
 * and non-production database resets.
 */
@Injectable()
export class AdminService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly jwtAuthCacheService: JwtAuthCacheService,
  ) {
    super(logger);
  }

  /**
   * Soft-deletes a user account and tears down all active sessions, social links,
   * and device tokens atomically.
   *
   * Executes a 10-step Prisma `$transaction`: soft-deletes the user and auth credentials,
   * detaches identities back to reclaimable ghost state (`userId: null, isVerified: false`),
   * revokes refresh sessions, deactivates push devices, dissolves matches while voiding
   * counterpart likes, voids outbound/inbound pending likes, and stamps `userPhoneHash` /
   * `blockedPhoneHash` (deleting phone-less orphan blocks). Afterwards, synchronously
   * revokes Redis JWT cache (`JwtAuthCacheService.revokeUser`), records an audit log,
   * and emits `USER_DELETED_EVENT` for asynchronous Supabase chat cleanup.
   *
   * @param targetUserId - ULID of the user account to soft-delete.
   * @param reason - Administrative reason recorded in structured logs and audit trails.
   * @throws {AdminUserNotFoundException} When no user exists for `targetUserId` or the user is already soft-deleted.
   */
  async deleteAccount(targetUserId: string, reason: string): Promise<void> {
    const ctx = { targetUserId, reason };

    const existingUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      include: {
        identities: true,
        authCredentials: true,
      },
    });

    if (!existingUser || existingUser.deletedAt) {
      this.logger.warn(
        'Admin delete account failed: user not found or already deleted',
        { ...ctx, step: 'validate' },
      );
      throw new AdminUserNotFoundException();
    }

    const now = new Date();

    const phoneCred = existingUser.authCredentials?.find(
      (c) => c.type === AuthCredentialType.PHONE && c.deletedAt === null,
    );
    const primaryPhoneHash = phoneCred?.valueHash ?? null;

    try {
      const userIdentityIds = existingUser.identities?.map((i) => i.id) ?? [];
      await this.prisma.$transaction(async (tx) => {
        await teardownSoftDeletedUserAccount(tx, {
          userId: targetUserId,
          userIdentityIds,
          primaryPhoneHash,
          now,
          stampTransactionPhoneHash: true,
        });
      });
    } catch (error) {
      this.logger.error('Admin delete account transaction failed', {
        ...ctx,
        step: 'persist_delete',
        err: serializeError(error),
      });
      throw error;
    }

    // Revoke user in Redis active auth cache synchronously with resilient error handling
    try {
      await this.jwtAuthCacheService.revokeUser(targetUserId);
    } catch (cacheErr) {
      this.logger.warn('Failed to revoke active user JWT cache in Redis', {
        ...ctx,
        step: 'revoke_jwt_cache',
        err: serializeError(cacheErr),
      });
    }

    this.logger.event(LOG_EVENT.ADMIN_ACCOUNT_DELETED, {
      targetUserId: ctx.targetUserId,
      reason: ctx.reason,
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_ACCOUNT_DELETED,
      userId: targetUserId,
      metadata: {
        deletedUserId: targetUserId,
        reason,
      },
    });

    this.eventEmitter.emit(
      USER_DELETED_EVENT,
      new UserDeletedEvent(targetUserId),
    );
  }

  /**
   * Truncates database contents for internal and staging testing from scratch.
   *
   * Executes atomic CASCADE truncation across all 22 user, session, interaction,
   * ledger, consent, and order tables, while completely preserving subscription plans,
   * pricing history, legal document versions, and payment gateway configurations.
   *
   * @param dto - Container for confirmation keyword and operational reason.
   * @returns Summary of successfully truncated tables and execution timestamp.
   */
  async truncateDatabase(
    dto: TruncateDatabaseRequestDto,
  ): Promise<TruncateDatabaseResponseDto> {
    const ctx = { reason: dto.reason };

    this.logger.warn('Admin database truncate initiated', {
      ...ctx,
      step: 'initiate_truncate',
    });

    try {
      await this.prisma.$executeRaw`
        TRUNCATE TABLE
          "AuthCredential",
          "Block",
          "ChatRoom",
          "ConsentLedger",
          "CreditLedger",
          "Device",
          "DsarExport",
          "Identity",
          "Like",
          "Match",
          "Message",
          "Notification",
          "NotificationPreference",
          "PaymentOrder",
          "SubscriptionEvent",
          "Transaction",
          "User",
          "UserLegalConsent",
          "UserProfile",
          "UserReport",
          "UserSession",
          "UserSubscription",
          "WhatsAppDeliveryTracker"
        RESTART IDENTITY CASCADE;
      `;
    } catch (error) {
      this.logger.error('Admin database truncate failed', {
        ...ctx,
        step: 'execute_truncate',
        err: serializeError(error),
      });
      throw error;
    }

    this.logger.event(LOG_EVENT.ADMIN_DATABASE_TRUNCATED, {
      truncatedTables: [...TRUNCATED_DATABASE_TABLES],
      reason: dto.reason,
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_DATABASE_TRUNCATED,
      userId: 'SYSTEM',
      metadata: {
        truncatedTables: [...TRUNCATED_DATABASE_TABLES],
        reason: dto.reason,
      },
    });

    return {
      success: true,
      message: 'Database truncated successfully',
      truncatedTables: [...TRUNCATED_DATABASE_TABLES],
      timestamp: new Date().toISOString(),
    };
  }
}
