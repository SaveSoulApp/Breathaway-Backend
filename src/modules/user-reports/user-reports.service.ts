import { Injectable } from '@nestjs/common';
import { Prisma, UserReportStatus, UserStatus } from '@prisma/client';

import { SortOrder } from '@common/enums';
import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  enqueuePostCommit,
  runInTransactionWithPostCommit,
} from '@infrastructure/database/transaction.utils';
import { AuditActionType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';

import {
  AlreadyReportedException,
  InvalidModerationActionException,
  InvalidReportContextException,
  ReportTargetNotFoundException,
  SelfReportException,
  UserReportNotFoundException,
} from './application/exceptions';
import {
  AdminUserReportQueryRequestDto,
  AdminUserReportResponseDto,
  CreateUserReportRequestDto,
  PaginatedAdminUserReportsResponseDto,
  PaginatedUserReportsResponseDto,
  ReviewUserReportRequestDto,
  UpdateUserModerationStatusRequestDto,
  UserModerationStatusResponseDto,
  UserReportListQueryRequestDto,
  UserReportResponseDto,
} from './dto';
import { UserModerationAction } from './enums';

const DEFAULT_REPORT_PAGE_SIZE = 20;
const MAX_USER_REPORT_PAGE_SIZE = 50;
const MAX_ADMIN_REPORT_PAGE_SIZE = 100;

const USER_REPORT_SELECT = {
  id: true,
  reportedUserId: true,
  reason: true,
  description: true,
  roomId: true,
  messageId: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserReportSelect;

const ADMIN_USER_REPORT_SELECT = {
  id: true,
  reporterUserId: true,
  reportedUserId: true,
  reason: true,
  description: true,
  roomId: true,
  messageId: true,
  status: true,
  reviewedByAdminId: true,
  reviewNotes: true,
  reviewedAt: true,
  createdAt: true,
  updatedAt: true,
  reported: {
    select: {
      status: true,
    },
  },
} satisfies Prisma.UserReportSelect;

type AdminUserReportRow = Prisma.UserReportGetPayload<{
  select: typeof ADMIN_USER_REPORT_SELECT;
}>;

/**
 * Owns user-submitted abuse reporting and administrative account moderation.
 *
 * Enforces self-report prevention, target existence checks, duplicate open-report
 * protection, chat-evidence ownership validation (IDOR guard), and atomic
 * moderation status transitions with session and Redis JWT cache revocation.
 */
@Injectable()
export class UserReportsService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly jwtAuthCacheService: JwtAuthCacheService,
  ) {
    super(logger);
  }

  /**
   * Submits a new abuse report from `reporterUserId` against `dto.reportedUserId`.
   *
   * Validates that:
   * 1. The reporter is not reporting themselves.
   * 2. The target user exists and is not soft-deleted.
   * 3. No active (`PENDING` or `UNDER_REVIEW`) report from the same reporter against the same target already exists.
   * 4. Any supplied `roomId` / `messageId` belongs to a chat room shared by these two users.
   */
  async create(
    reporterUserId: string,
    dto: CreateUserReportRequestDto,
  ): Promise<UserReportResponseDto> {
    const { reportedUserId, reason } = dto;
    const ctx = { reporterUserId, reportedUserId, reason };

    this.logger.log('User report submission started', {
      ...ctx,
      step: 'init',
    });

    if (reporterUserId === reportedUserId) {
      this.logger.warn('User report rejected: cannot report self', {
        ...ctx,
        step: 'validate',
      });
      throw new SelfReportException();
    }

    const targetUser = await this.prisma.user.findFirst({
      where: { id: reportedUserId, deletedAt: null },
      select: { id: true },
    });

    if (!targetUser) {
      this.logger.warn('User report rejected: target user not found', {
        ...ctx,
        step: 'validate',
      });
      throw new ReportTargetNotFoundException();
    }

    const { roomId, messageId } = await this.validateChatEvidenceContext(
      reporterUserId,
      reportedUserId,
      dto.roomId,
      dto.messageId,
    );

    const description =
      dto.description && dto.description.trim().length > 0
        ? dto.description.trim()
        : null;

    let report: UserReportResponseDto;
    try {
      // Lock reporter row inside the transaction so concurrent submissions for the
      // same (reporterUserId, reportedUserId) pair serialize before checking open reports.
      report = await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${reporterUserId} FOR UPDATE`;
        }

        const existingOpenReport = await tx.userReport.findFirst({
          where: {
            reporterUserId,
            reportedUserId,
            status: {
              in: [UserReportStatus.PENDING, UserReportStatus.UNDER_REVIEW],
            },
          },
          select: { id: true },
        });

        if (existingOpenReport) {
          this.logger.warn('User report rejected: open report already exists', {
            ...ctx,
            existingReportId: existingOpenReport.id,
            step: 'duplicate_check',
          });
          throw new AlreadyReportedException();
        }

        return tx.userReport.create({
          data: {
            reporterUserId,
            reportedUserId,
            reason,
            description,
            roomId,
            messageId,
            status: UserReportStatus.PENDING,
          },
          select: USER_REPORT_SELECT,
        });
      });
    } catch (error) {
      if (error instanceof AlreadyReportedException) {
        throw error;
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          'User report rejected on unique open-report constraint',
          {
            ...ctx,
            step: 'duplicate_check',
          },
        );
        throw new AlreadyReportedException();
      }
      this.logger.error('Failed to persist user report', {
        ...ctx,
        step: 'persist_report',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.USER_REPORT_CREATED,
      userId: reporterUserId,
      resourceId: report.id,
      metadata: {
        reportedUserId,
        reason,
        hasRoomContext: roomId !== null,
        hasMessageContext: messageId !== null,
      },
    });

    this.logger.event(LOG_EVENT.USER_REPORT_CREATED, {
      ...ctx,
      reportId: report.id,
    });

    return report;
  }

  /**
   * Lists paginated abuse reports submitted by the authenticated caller.
   */
  async findAllForUser(
    reporterUserId: string,
    query: UserReportListQueryRequestDto,
  ): Promise<PaginatedUserReportsResponseDto> {
    const {
      page = 1,
      limit = DEFAULT_REPORT_PAGE_SIZE,
      status,
      sortOrder = SortOrder.DESC,
    } = query;
    const safeLimit = Math.min(MAX_USER_REPORT_PAGE_SIZE, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.UserReportWhereInput = {
      reporterUserId,
      ...(status ? { status } : {}),
    };

    const [total, data] = await Promise.all([
      this.prisma.userReport.count({ where }),
      this.prisma.userReport.findMany({
        where,
        orderBy: { createdAt: sortOrder },
        skip,
        take: safeLimit,
        select: USER_REPORT_SELECT,
      }),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

    return {
      data,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNext: safePage < totalPages,
        hasPrev: safePage > 1 && total > 0,
      },
    };
  }

  /**
   * Retrieves a single report owned by the calling reporter.
   */
  async findOneForUser(
    id: string,
    reporterUserId: string,
  ): Promise<UserReportResponseDto> {
    const report = await this.prisma.userReport.findFirst({
      where: { id, reporterUserId },
      select: USER_REPORT_SELECT,
    });

    if (!report) {
      this.logger.warn('User report not found for reporter', {
        reportId: id,
        reporterUserId,
        step: 'fetch',
      });
      throw new UserReportNotFoundException();
    }

    return report;
  }

  /**
   * Lists paginated abuse reports for administrative moderation triage.
   */
  async findAllForAdmin(
    query: AdminUserReportQueryRequestDto,
  ): Promise<PaginatedAdminUserReportsResponseDto> {
    const {
      page = 1,
      limit = DEFAULT_REPORT_PAGE_SIZE,
      status,
      reason,
      reporterUserId,
      reportedUserId,
      sortOrder = SortOrder.ASC,
    } = query;
    const safeLimit = Math.min(MAX_ADMIN_REPORT_PAGE_SIZE, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.UserReportWhereInput = {
      ...(status ? { status } : {}),
      ...(reason ? { reason } : {}),
      ...(reporterUserId ? { reporterUserId } : {}),
      ...(reportedUserId ? { reportedUserId } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.userReport.count({ where }),
      this.prisma.userReport.findMany({
        where,
        orderBy: { createdAt: sortOrder },
        skip,
        take: safeLimit,
        select: ADMIN_USER_REPORT_SELECT,
      }),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

    return {
      data: rows.map((row) => this.mapAdminReportRow(row)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNext: safePage < totalPages,
        hasPrev: safePage > 1 && total > 0,
      },
    };
  }

  /**
   * Retrieves a single report by ID for administrative review.
   */
  async findOneForAdmin(id: string): Promise<AdminUserReportResponseDto> {
    const row = await this.prisma.userReport.findUnique({
      where: { id },
      select: ADMIN_USER_REPORT_SELECT,
    });

    if (!row) {
      this.logger.warn('Admin user report lookup failed: not found', {
        reportId: id,
        step: 'fetch',
      });
      throw new UserReportNotFoundException();
    }

    return this.mapAdminReportRow(row);
  }

  /**
   * Reviews a `UserReport` and optionally applies a `SUSPEND` or `BAN` moderation
   * action to the reported user atomically within a single transaction.
   */
  async reviewReport(
    id: string,
    dto: ReviewUserReportRequestDto,
    adminIdentifier: string,
  ): Promise<AdminUserReportResponseDto> {
    const ctx = { reportId: id, status: dto.status, adminIdentifier };
    this.logger.log('User report review started', { ...ctx, step: 'init' });

    if (dto.status === UserReportStatus.PENDING) {
      this.logger.warn('Report review rejected: cannot revert to PENDING', {
        ...ctx,
        step: 'validate',
      });
      throw new InvalidModerationActionException(
        'Cannot transition a user report back to PENDING',
      );
    }

    const moderationAction = dto.moderationAction ?? UserModerationAction.NONE;

    if (
      moderationAction !== UserModerationAction.NONE &&
      dto.status !== UserReportStatus.RESOLVED_ACTION_TAKEN
    ) {
      this.logger.warn(
        'Report review rejected: moderation action requires RESOLVED_ACTION_TAKEN',
        { ...ctx, moderationAction, step: 'validate' },
      );
      throw new InvalidModerationActionException(
        'Account moderation actions require report status RESOLVED_ACTION_TAKEN',
      );
    }

    const suspendedUntilDate = this.parseAndValidateSuspendedUntil(
      moderationAction === UserModerationAction.SUSPEND
        ? UserStatus.SUSPENDED
        : UserStatus.ACTIVE,
      dto.suspendedUntil,
    );

    const existing = await this.prisma.userReport.findUnique({
      where: { id },
      select: {
        id: true,
        reportedUserId: true,
        reason: true,
        status: true,
        reported: {
          select: {
            id: true,
            deletedAt: true,
            status: true,
          },
        },
      },
    });

    if (!existing) {
      this.logger.warn('Report review failed: report not found', {
        ...ctx,
        step: 'fetch',
      });
      throw new UserReportNotFoundException();
    }

    if (
      existing.status === UserReportStatus.RESOLVED_ACTION_TAKEN ||
      existing.status === UserReportStatus.DISMISSED
    ) {
      this.logger.warn('Report review rejected: report is already finalized', {
        ...ctx,
        currentStatus: existing.status,
        step: 'validate_transition',
      });
      throw new InvalidModerationActionException(
        'Cannot modify a user report that has already been finalized',
      );
    }

    if (moderationAction !== UserModerationAction.NONE) {
      if (!existing.reported || existing.reported.deletedAt) {
        this.logger.warn(
          'Report review rejected: reported user not found or deleted',
          {
            ...ctx,
            reportedUserId: existing.reportedUserId,
            step: 'validate_target',
          },
        );
        throw new ReportTargetNotFoundException(
          'Reported user account was not found or has been deleted',
        );
      }

      if (
        existing.reported.status === UserStatus.BANNED &&
        moderationAction === UserModerationAction.SUSPEND
      ) {
        this.logger.warn(
          'Report review rejected: cannot downgrade banned user to suspended',
          {
            ...ctx,
            reportedUserId: existing.reportedUserId,
            step: 'validate_target',
          },
        );
        throw new InvalidModerationActionException(
          'Cannot downgrade a permanently banned user to suspended',
        );
      }
    }

    const now = DateUtil.now();
    // Preserve existing reviewNotes when omitted; only overwrite if explicitly supplied.
    const reviewNotesUpdate =
      dto.reviewNotes === undefined
        ? {}
        : {
            reviewNotes:
              dto.reviewNotes.trim().length > 0 ? dto.reviewNotes.trim() : null,
          };
    const statusReason =
      dto.statusReason && dto.statusReason.trim().length > 0
        ? dto.statusReason.trim()
        : null;

    let updatedReport: AdminUserReportRow;
    let appliedTargetStatus: UserStatus | null = null;

    try {
      updatedReport = await runInTransactionWithPostCommit(
        this.prisma,
        async (tx) => {
          const reportRow = await tx.userReport.update({
            where: { id },
            data: {
              status: dto.status,
              ...reviewNotesUpdate,
              reviewedByAdminId: adminIdentifier,
              reviewedAt: now,
            },
            select: ADMIN_USER_REPORT_SELECT,
          });

          if (moderationAction === UserModerationAction.SUSPEND) {
            appliedTargetStatus = UserStatus.SUSPENDED;
            await this.applyUserModerationTx(
              tx,
              existing.reportedUserId,
              UserStatus.SUSPENDED,
              suspendedUntilDate,
              statusReason,
              now,
            );
          } else if (moderationAction === UserModerationAction.BAN) {
            appliedTargetStatus = UserStatus.BANNED;
            await this.applyUserModerationTx(
              tx,
              existing.reportedUserId,
              UserStatus.BANNED,
              null,
              statusReason,
              now,
            );
          }

          enqueuePostCommit(tx, () => {
            this.emitAuditLog({
              actionType: AuditActionType.USER_REPORT_REVIEWED,
              userId: existing.reportedUserId,
              resourceId: id,
              metadata: {
                status: dto.status,
                moderationAction,
                adminIdentifier,
              },
            });

            this.logger.event(LOG_EVENT.USER_REPORT_REVIEWED, {
              ...ctx,
              reportedUserId: existing.reportedUserId,
              moderationAction,
            });

            if (appliedTargetStatus) {
              this.emitAuditLog({
                actionType: AuditActionType.USER_MODERATION_UPDATED,
                userId: existing.reportedUserId,
                resourceId: existing.reportedUserId,
                metadata: {
                  status: appliedTargetStatus,
                  reportId: id,
                  adminIdentifier,
                },
              });

              this.logger.event(LOG_EVENT.USER_MODERATION_UPDATED, {
                userId: existing.reportedUserId,
                status: appliedTargetStatus,
                reportId: id,
                adminIdentifier,
              });
            }
          });

          return reportRow;
        },
      );
    } catch (error) {
      this.logger.error('Failed to review user report', {
        ...ctx,
        step: 'persist_review',
        err: serializeError(error),
      });
      throw error;
    }

    if (appliedTargetStatus) {
      await this.revokeUserAuthCache(existing.reportedUserId, ctx);
    }

    return this.mapAdminReportRow(updatedReport);
  }

  /**
   * Directly updates a user account's moderation status (`ACTIVE`, `SUSPENDED`, or `BANNED`).
   * Revokes active sessions and Redis auth cache immediately when restricting an account.
   */
  async updateUserModerationStatus(
    userId: string,
    dto: UpdateUserModerationStatusRequestDto,
    adminIdentifier: string,
  ): Promise<UserModerationStatusResponseDto> {
    const ctx = { targetUserId: userId, status: dto.status, adminIdentifier };
    this.logger.log('User moderation status update started', {
      ...ctx,
      step: 'init',
    });

    const suspendedUntilDate = this.parseAndValidateSuspendedUntil(
      dto.status,
      dto.suspendedUntil,
    );

    const existingUser = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true },
    });

    if (!existingUser) {
      this.logger.warn('User moderation update failed: user not found', {
        ...ctx,
        step: 'validate',
      });
      throw new ReportTargetNotFoundException('User not found');
    }

    const now = DateUtil.now();
    const statusReason =
      dto.statusReason && dto.statusReason.trim().length > 0
        ? dto.statusReason.trim()
        : null;

    let updatedUser: UserModerationStatusResponseDto;
    try {
      updatedUser = await this.prisma.$transaction(async (tx) => {
        return this.applyUserModerationTx(
          tx,
          userId,
          dto.status,
          suspendedUntilDate,
          statusReason,
          now,
        );
      });
    } catch (error) {
      this.logger.error('Failed to update user moderation status', {
        ...ctx,
        step: 'persist_moderation',
        err: serializeError(error),
      });
      throw error;
    }

    if (
      dto.status === UserStatus.SUSPENDED ||
      dto.status === UserStatus.BANNED
    ) {
      await this.revokeUserAuthCache(userId, ctx);
    }

    this.emitAuditLog({
      actionType: AuditActionType.USER_MODERATION_UPDATED,
      userId,
      resourceId: userId,
      metadata: {
        status: dto.status,
        suspendedUntil: updatedUser.suspendedUntil?.toISOString() ?? null,
        adminIdentifier,
      },
    });

    this.logger.event(LOG_EVENT.USER_MODERATION_UPDATED, {
      ...ctx,
    });

    return updatedUser;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Private helpers
  // ──────────────────────────────────────────────────────────────────────────

  private async validateChatEvidenceContext(
    reporterUserId: string,
    reportedUserId: string,
    roomId?: string,
    messageId?: string,
  ): Promise<{ roomId: string | null; messageId: string | null }> {
    if (!roomId && !messageId) {
      return { roomId: null, messageId: null };
    }

    if (messageId) {
      const message = await this.prisma.message.findUnique({
        where: { id: messageId },
        select: {
          id: true,
          roomId: true,
          room: {
            select: {
              id: true,
              userOneId: true,
              userTwoId: true,
            },
          },
        },
      });

      if (
        !message ||
        (roomId && message.roomId !== roomId) ||
        !this.roomMatchesParticipants(
          message.room,
          reporterUserId,
          reportedUserId,
        )
      ) {
        this.logger.warn(
          'User report rejected: invalid message/room context for participants',
          {
            reporterUserId,
            reportedUserId,
            roomId: roomId ?? null,
            messageId,
            step: 'validate_context',
          },
        );
        throw new InvalidReportContextException();
      }

      return { roomId: message.roomId, messageId: message.id };
    }

    const room = await this.prisma.chatRoom.findUnique({
      where: { id: roomId! },
      select: {
        id: true,
        userOneId: true,
        userTwoId: true,
      },
    });

    if (
      !room ||
      !this.roomMatchesParticipants(room, reporterUserId, reportedUserId)
    ) {
      this.logger.warn(
        'User report rejected: invalid room context for participants',
        {
          reporterUserId,
          reportedUserId,
          roomId,
          step: 'validate_context',
        },
      );
      throw new InvalidReportContextException();
    }

    return { roomId: room.id, messageId: null };
  }

  private roomMatchesParticipants(
    room: { userOneId: string; userTwoId: string },
    userA: string,
    userB: string,
  ): boolean {
    return (
      (room.userOneId === userA && room.userTwoId === userB) ||
      (room.userOneId === userB && room.userTwoId === userA)
    );
  }

  private parseAndValidateSuspendedUntil(
    targetStatus: UserStatus,
    rawSuspendedUntil?: string,
  ): Date | null {
    if (!rawSuspendedUntil) {
      return null;
    }

    if (targetStatus !== UserStatus.SUSPENDED) {
      throw new InvalidModerationActionException(
        'suspendedUntil is only valid when suspending an account',
      );
    }

    const parsed = DateUtil.parse(rawSuspendedUntil);
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.getTime() <= DateUtil.now().getTime()
    ) {
      throw new InvalidModerationActionException(
        'suspendedUntil must be a valid future ISO-8601 timestamp',
      );
    }

    return parsed;
  }

  private async applyUserModerationTx(
    tx: Prisma.TransactionClient,
    userId: string,
    status: UserStatus,
    suspendedUntil: Date | null,
    statusReason: string | null,
    now: Date,
  ): Promise<UserModerationStatusResponseDto> {
    const data: Prisma.UserUpdateInput =
      status === UserStatus.ACTIVE
        ? {
            status: UserStatus.ACTIVE,
            suspendedUntil: null,
            bannedAt: null,
            statusReason,
          }
        : status === UserStatus.SUSPENDED
          ? {
              status: UserStatus.SUSPENDED,
              suspendedUntil,
              bannedAt: null,
              statusReason,
            }
          : {
              status: UserStatus.BANNED,
              suspendedUntil: null,
              bannedAt: now,
              statusReason,
            };

    const updated = await tx.user.update({
      where: { id: userId },
      data,
      select: {
        id: true,
        status: true,
        suspendedUntil: true,
        bannedAt: true,
        statusReason: true,
      },
    });

    if (status === UserStatus.SUSPENDED || status === UserStatus.BANNED) {
      await tx.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      });

      if (status === UserStatus.BANNED) {
        await tx.device.updateMany({
          where: { userId, isActive: true },
          data: { isActive: false },
        });
      }
    }

    return {
      userId: updated.id,
      status: updated.status,
      suspendedUntil: updated.suspendedUntil,
      bannedAt: updated.bannedAt,
      statusReason: updated.statusReason,
    };
  }

  private async revokeUserAuthCache(
    userId: string,
    ctx: Record<string, unknown>,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.jwtAuthCacheService.revokeAllBefore(userId),
      this.jwtAuthCacheService.revokeUser(userId),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn('Failed to revoke active user JWT cache in Redis', {
          ...ctx,
          targetUserId: userId,
          step: 'revoke_jwt_cache',
          err: serializeError(result.reason),
        });
      }
    }
  }

  private mapAdminReportRow(
    row: AdminUserReportRow,
  ): AdminUserReportResponseDto {
    return {
      id: row.id,
      reporterUserId: row.reporterUserId,
      reportedUserId: row.reportedUserId,
      reportedUserStatus: row.reported?.status ?? null,
      reason: row.reason,
      description: row.description,
      roomId: row.roomId,
      messageId: row.messageId,
      status: row.status,
      reviewedByAdminId: row.reviewedByAdminId,
      reviewNotes: row.reviewNotes,
      reviewedAt: row.reviewedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
