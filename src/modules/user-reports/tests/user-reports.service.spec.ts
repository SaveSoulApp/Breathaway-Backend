import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  Prisma,
  UserReportReason,
  UserReportStatus,
  UserStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { AuditActionType } from '@modules/audit/dto';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';

import {
  AlreadyReportedException,
  InvalidModerationActionException,
  InvalidReportContextException,
  ReportTargetNotFoundException,
  SelfReportException,
  UserReportNotFoundException,
} from '../application/exceptions';
import { UserModerationAction } from '../enums';
import { UserReportsService } from '../user-reports.service';

describe('UserReportsService', () => {
  let service: UserReportsService;
  let prisma: MockPrismaService;
  let eventEmitter: { emit: jest.Mock };
  let jwtAuthCacheService: {
    revokeAllBefore: jest.Mock;
    revokeUser: jest.Mock;
  };

  const mockLogger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    event: jest.fn(),
  };

  const loggerServiceMock = {
    forContext: jest.fn().mockReturnValue(mockLogger),
  };

  const reporterId = '01JQ8ZC5X9T7VBN3KDME4RGWF1';
  const reportedId = '01JQ8ZC5X9T7VBN3KDME4RGWF2';
  const reportId = '01JQ8ZC5X9T7VBN3KDME4RGWF3';
  const roomId = '550e8400-e29b-41d4-a716-446655440000';
  const messageId = '550e8400-e29b-41d4-a716-446655440001';

  beforeEach(async () => {
    jwtAuthCacheService = {
      revokeAllBefore: jest.fn().mockResolvedValue(undefined),
      revokeUser: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserReportsService,
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: JwtAuthCacheService, useValue: jwtAuthCacheService },
      ],
    }).compile();

    service = module.get<UserReportsService>(UserReportsService);
    prisma = module.get(PrismaService);
    eventEmitter = module.get(EventEmitter2);

    (prisma.$transaction as jest.Mock).mockImplementation(
      (cb: (tx: unknown) => unknown) =>
        typeof cb === 'function' ? cb(prisma) : cb,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('should create a user report, emit audit log and logger event', async () => {
      // Arrange
      const now = DateUtil.now();
      const createdReport = {
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.HARASSMENT,
        description: 'Repeated unwanted messages',
        roomId,
        messageId,
        status: UserReportStatus.PENDING,
        createdAt: now,
        updatedAt: now,
      };
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.userReport.findFirst.mockResolvedValue(null);
      prisma.message.findUnique.mockResolvedValue({
        id: messageId,
        roomId,
        room: {
          id: roomId,
          userOneId: reporterId,
          userTwoId: reportedId,
        },
      } as never);
      prisma.userReport.create.mockResolvedValue(createdReport as never);

      // Act
      const result = await service.create(reporterId, {
        reportedUserId: reportedId,
        reason: UserReportReason.HARASSMENT,
        description: '  Repeated unwanted messages  ',
        roomId,
        messageId,
      });

      // Assert
      expect(result).toEqual(createdReport);
      expect(prisma.userReport.create).toHaveBeenCalledWith({
        data: {
          reporterUserId: reporterId,
          reportedUserId: reportedId,
          reason: UserReportReason.HARASSMENT,
          description: 'Repeated unwanted messages',
          roomId,
          messageId,
          status: UserReportStatus.PENDING,
        },
        select: expect.any(Object),
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: AuditActionType.USER_REPORT_CREATED,
          userId: reporterId,
          resourceId: reportId,
        }),
      );
      expect(mockLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.USER_REPORT_CREATED,
        expect.objectContaining({ reportId }),
      );
    });

    it('should throw SelfReportException when reporting self', async () => {
      // Arrange
      const dto = {
        reportedUserId: reporterId,
        reason: UserReportReason.SPAM,
      };

      // Act & Assert
      await expect(service.create(reporterId, dto)).rejects.toThrow(
        SelfReportException,
      );
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('should throw ReportTargetNotFoundException when target user does not exist', async () => {
      // Arrange
      prisma.user.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.create(reporterId, {
          reportedUserId: reportedId,
          reason: UserReportReason.SPAM,
        }),
      ).rejects.toThrow(ReportTargetNotFoundException);
    });

    it('should throw AlreadyReportedException when an open report already exists', async () => {
      // Arrange
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.userReport.findFirst.mockResolvedValue({
        id: 'existing-report',
      } as never);

      // Act & Assert
      await expect(
        service.create(reporterId, {
          reportedUserId: reportedId,
          reason: UserReportReason.SPAM,
        }),
      ).rejects.toThrow(AlreadyReportedException);
    });

    it('should throw InvalidReportContextException when message belongs to unrelated participants', async () => {
      // Arrange
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.userReport.findFirst.mockResolvedValue(null);
      prisma.message.findUnique.mockResolvedValue({
        id: messageId,
        roomId,
        room: {
          id: roomId,
          userOneId: 'other-user-1',
          userTwoId: 'other-user-2',
        },
      } as never);

      // Act & Assert
      await expect(
        service.create(reporterId, {
          reportedUserId: reportedId,
          reason: UserReportReason.HARASSMENT,
          messageId,
        }),
      ).rejects.toThrow(InvalidReportContextException);
    });

    it('should log and rethrow an error if create fails', async () => {
      // Arrange
      const dbError = new Error('DB insert failure');
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.userReport.findFirst.mockResolvedValue(null);
      prisma.userReport.create.mockRejectedValue(dbError);

      // Act & Assert
      await expect(
        service.create(reporterId, {
          reportedUserId: reportedId,
          reason: UserReportReason.OTHER,
        }),
      ).rejects.toThrow(dbError);
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to persist user report',
        expect.objectContaining({ step: 'persist_report' }),
      );
    });

    it('should translate P2002 unique violation into AlreadyReportedException', async () => {
      // Arrange
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: 'test' },
      );
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.userReport.findFirst.mockResolvedValue(null);
      prisma.userReport.create.mockRejectedValue(p2002);

      // Act & Assert
      await expect(
        service.create(reporterId, {
          reportedUserId: reportedId,
          reason: UserReportReason.SPAM,
        }),
      ).rejects.toThrow(AlreadyReportedException);
    });
  });

  describe('findAllForUser', () => {
    it('should return paginated reports scoped to the reporter', async () => {
      // Arrange
      prisma.userReport.count.mockResolvedValue(1);
      prisma.userReport.findMany.mockResolvedValue([
        {
          id: reportId,
          reportedUserId: reportedId,
          reason: UserReportReason.SPAM,
          description: null,
          roomId: null,
          messageId: null,
          status: UserReportStatus.PENDING,
          createdAt: DateUtil.now(),
          updatedAt: DateUtil.now(),
        },
      ] as never);

      // Act
      const result = await service.findAllForUser(reporterId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
      expect(prisma.userReport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { reporterUserId: reporterId },
        }),
      );
    });
  });

  describe('findOneForUser', () => {
    it('should throw UserReportNotFoundException when report is not owned by reporter', async () => {
      // Arrange
      prisma.userReport.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.findOneForUser(reportId, reporterId),
      ).rejects.toThrow(UserReportNotFoundException);
    });
  });

  describe('reviewReport', () => {
    it('should update report and atomically ban user, revoke sessions and devices, and evict auth cache', async () => {
      // Arrange
      const now = DateUtil.now();
      prisma.userReport.findUnique.mockResolvedValue({
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.SCAM_OR_FRAUD,
        status: UserReportStatus.PENDING,
        reported: {
          id: reportedId,
          deletedAt: null,
          status: UserStatus.ACTIVE,
        },
      } as never);
      prisma.userReport.update.mockResolvedValue({
        id: reportId,
        reporterUserId: reporterId,
        reportedUserId: reportedId,
        reason: UserReportReason.SCAM_OR_FRAUD,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.RESOLVED_ACTION_TAKEN,
        reviewedByAdminId: 'admin-1',
        reviewNotes: 'Confirmed scam',
        reviewedAt: now,
        createdAt: now,
        updatedAt: now,
        reported: { status: UserStatus.BANNED },
      } as never);
      prisma.user.update.mockResolvedValue({
        id: reportedId,
        status: UserStatus.BANNED,
        suspendedUntil: null,
        bannedAt: now,
        statusReason: 'Confirmed scam',
      } as never);

      // Act
      const result = await service.reviewReport(
        reportId,
        {
          status: UserReportStatus.RESOLVED_ACTION_TAKEN,
          moderationAction: UserModerationAction.BAN,
          reviewNotes: 'Confirmed scam',
        },
        'admin-1',
      );

      // Assert
      expect(result.reportedUserStatus).toBe(UserStatus.BANNED);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: reportedId },
          data: expect.objectContaining({
            status: UserStatus.BANNED,
            bannedAt: expect.any(Date),
            statusReason: null,
          }),
        }),
      );
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: reportedId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prisma.device.updateMany).toHaveBeenCalledWith({
        where: { userId: reportedId, isActive: true },
        data: { isActive: false },
      });
      expect(jwtAuthCacheService.revokeAllBefore).toHaveBeenCalledWith(
        reportedId,
      );
      expect(jwtAuthCacheService.revokeUser).toHaveBeenCalledWith(reportedId);
    });

    it('should throw InvalidModerationActionException when reverting report to PENDING', async () => {
      // Act & Assert
      await expect(
        service.reviewReport(
          reportId,
          { status: UserReportStatus.PENDING },
          'admin-1',
        ),
      ).rejects.toThrow(InvalidModerationActionException);
    });

    it('should throw InvalidModerationActionException when applying BAN with DISMISSED status', async () => {
      // Act & Assert
      await expect(
        service.reviewReport(
          reportId,
          {
            status: UserReportStatus.DISMISSED,
            moderationAction: UserModerationAction.BAN,
          },
          'admin-1',
        ),
      ).rejects.toThrow(InvalidModerationActionException);
    });

    it('should log and rethrow when review transaction fails', async () => {
      // Arrange
      const dbError = new Error('Transaction failed');
      prisma.userReport.findUnique.mockResolvedValue({
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.SPAM,
        status: UserReportStatus.PENDING,
        reported: {
          id: reportedId,
          deletedAt: null,
          status: UserStatus.ACTIVE,
        },
      } as never);
      prisma.userReport.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(
        service.reviewReport(
          reportId,
          { status: UserReportStatus.DISMISSED },
          'admin-1',
        ),
      ).rejects.toThrow(dbError);
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to review user report',
        expect.objectContaining({ step: 'persist_review' }),
      );
    });

    it('should reject modifying an already finalized report', async () => {
      // Arrange
      prisma.userReport.findUnique.mockResolvedValue({
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.SPAM,
        status: UserReportStatus.DISMISSED,
        reported: {
          id: reportedId,
          deletedAt: null,
          status: UserStatus.ACTIVE,
        },
      } as never);

      // Act & Assert
      await expect(
        service.reviewReport(
          reportId,
          { status: UserReportStatus.UNDER_REVIEW },
          'admin-1',
        ),
      ).rejects.toThrow(InvalidModerationActionException);
    });

    it('should reject downgrading an already BANNED user to SUSPENDED', async () => {
      // Arrange
      prisma.userReport.findUnique.mockResolvedValue({
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.HARASSMENT,
        status: UserReportStatus.UNDER_REVIEW,
        reported: {
          id: reportedId,
          deletedAt: null,
          status: UserStatus.BANNED,
        },
      } as never);

      // Act & Assert
      await expect(
        service.reviewReport(
          reportId,
          {
            status: UserReportStatus.RESOLVED_ACTION_TAKEN,
            moderationAction: UserModerationAction.SUSPEND,
          },
          'admin-1',
        ),
      ).rejects.toThrow(InvalidModerationActionException);
    });

    it('should preserve existing reviewNotes when omitted and still call revokeUser if revokeAllBefore fails', async () => {
      // Arrange
      const now = DateUtil.now();
      jwtAuthCacheService.revokeAllBefore.mockRejectedValueOnce(
        new Error('Redis timeout'),
      );
      prisma.userReport.findUnique.mockResolvedValue({
        id: reportId,
        reportedUserId: reportedId,
        reason: UserReportReason.HARASSMENT,
        status: UserReportStatus.UNDER_REVIEW,
        reported: {
          id: reportedId,
          deletedAt: null,
          status: UserStatus.ACTIVE,
        },
      } as never);
      prisma.userReport.update.mockResolvedValue({
        id: reportId,
        reporterUserId: reporterId,
        reportedUserId: reportedId,
        reason: UserReportReason.HARASSMENT,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.RESOLVED_ACTION_TAKEN,
        reviewedByAdminId: 'admin-1',
        reviewNotes: 'Previous notes',
        reviewedAt: now,
        createdAt: now,
        updatedAt: now,
        reported: { status: UserStatus.BANNED },
      } as never);
      prisma.user.update.mockResolvedValue({
        id: reportedId,
        status: UserStatus.BANNED,
        suspendedUntil: null,
        bannedAt: now,
        statusReason: null,
      } as never);

      // Act
      await service.reviewReport(
        reportId,
        {
          status: UserReportStatus.RESOLVED_ACTION_TAKEN,
          moderationAction: UserModerationAction.BAN,
        },
        'admin-1',
      );

      // Assert
      const updateCall = prisma.userReport.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('reviewNotes');
      expect(jwtAuthCacheService.revokeUser).toHaveBeenCalledWith(reportedId);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to revoke active user JWT cache in Redis',
        expect.objectContaining({ step: 'revoke_jwt_cache' }),
      );
    });
  });

  describe('updateUserModerationStatus', () => {
    it('should suspend user until future date and revoke active sessions', async () => {
      // Arrange
      const futureIso = new Date(Date.now() + 86_400_000).toISOString();
      const futureDate = DateUtil.parse(futureIso);
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.user.update.mockResolvedValue({
        id: reportedId,
        status: UserStatus.SUSPENDED,
        suspendedUntil: futureDate,
        bannedAt: null,
        statusReason: 'Temporary cooldown',
      } as never);

      // Act
      const result = await service.updateUserModerationStatus(
        reportedId,
        {
          status: UserStatus.SUSPENDED,
          suspendedUntil: futureIso,
          statusReason: 'Temporary cooldown',
        },
        'admin-1',
      );

      // Assert
      expect(result.status).toBe(UserStatus.SUSPENDED);
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: reportedId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prisma.device.updateMany).not.toHaveBeenCalled();
      expect(jwtAuthCacheService.revokeUser).toHaveBeenCalledWith(reportedId);
    });

    it('should throw InvalidModerationActionException when suspendedUntil is in the past', async () => {
      // Arrange
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();

      // Act & Assert
      await expect(
        service.updateUserModerationStatus(
          reportedId,
          { status: UserStatus.SUSPENDED, suspendedUntil: pastIso },
          'admin-1',
        ),
      ).rejects.toThrow(InvalidModerationActionException);
    });

    it('should throw ReportTargetNotFoundException when user does not exist', async () => {
      // Arrange
      prisma.user.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.updateUserModerationStatus(
          reportedId,
          { status: UserStatus.ACTIVE },
          'admin-1',
        ),
      ).rejects.toThrow(ReportTargetNotFoundException);
    });

    it('should log and rethrow if moderation persistence fails', async () => {
      // Arrange
      const dbError = new Error('Moderation update error');
      prisma.user.findFirst.mockResolvedValue({ id: reportedId } as never);
      prisma.user.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(
        service.updateUserModerationStatus(
          reportedId,
          { status: UserStatus.ACTIVE },
          'admin-1',
        ),
      ).rejects.toThrow(dbError);
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to update user moderation status',
        expect.objectContaining({ step: 'persist_moderation' }),
      );
    });
  });
});
