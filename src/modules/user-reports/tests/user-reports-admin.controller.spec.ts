import { GUARDS_METADATA } from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { UserReportReason, UserReportStatus, UserStatus } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { DateUtil } from '@common/utils/date.utils';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { UserModerationAction } from '../enums';
import { UserReportsAdminController } from '../user-reports-admin.controller';
import { UserReportsService } from '../user-reports.service';

describe('UserReportsAdminController', () => {
  let controller: UserReportsAdminController;
  let service: jest.Mocked<UserReportsService>;

  const loggerServiceMock = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
    }),
  };

  beforeEach(async () => {
    const mockService = {
      findAllForAdmin: jest.fn(),
      findOneForAdmin: jest.fn(),
      reviewReport: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserReportsAdminController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: UserReportsService, useValue: mockService },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<UserReportsAdminController>(
      UserReportsAdminController,
    );
    service = module.get(UserReportsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('enforces AdminOidcAuthGuard and @SkipClientIdentity() at class level', () => {
    // Arrange & Act
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      UserReportsAdminController,
    );
    const skipClientIdentity = Reflect.getMetadata(
      SKIP_CLIENT_IDENTITY_META,
      UserReportsAdminController,
    );

    // Assert
    expect(guards).toContain(AdminOidcAuthGuard);
    expect(skipClientIdentity).toBe(true);
  });

  describe('findAll', () => {
    it('delegates query parameters to UserReportsService.findAllForAdmin', async () => {
      // Arrange
      const query = { page: 1, limit: 20, status: UserReportStatus.PENDING };
      const expected = {
        data: [],
        meta: {
          page: 1,
          limit: 20,
          total: 0,
          totalPages: 0,
          hasNext: false,
          hasPrev: false,
        },
      };
      service.findAllForAdmin.mockResolvedValue(expected);

      // Act
      const result = await controller.findAll(query);

      // Assert
      expect(service.findAllForAdmin).toHaveBeenCalledWith(query);
      expect(result).toEqual(expected);
    });
  });

  describe('findOne', () => {
    it('delegates report lookup to UserReportsService.findOneForAdmin', async () => {
      // Arrange
      const now = DateUtil.now();
      const expected = {
        id: 'report-1',
        reporterUserId: 'user-1',
        reportedUserId: 'user-2',
        reportedUserStatus: UserStatus.ACTIVE,
        reason: UserReportReason.SPAM,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.PENDING,
        reviewedByAdminId: null,
        reviewNotes: null,
        reviewedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      service.findOneForAdmin.mockResolvedValue(expected);

      // Act
      const result = await controller.findOne('report-1');

      // Assert
      expect(service.findOneForAdmin).toHaveBeenCalledWith('report-1');
      expect(result).toEqual(expected);
    });
  });

  describe('review', () => {
    it('delegates report review to UserReportsService.reviewReport with resolved admin ID', async () => {
      // Arrange
      const now = DateUtil.now();
      const dto = {
        status: UserReportStatus.RESOLVED_ACTION_TAKEN,
        moderationAction: UserModerationAction.BAN,
        reviewNotes: 'Verified abuse',
      };
      const expected = {
        id: 'report-1',
        reporterUserId: 'user-1',
        reportedUserId: 'user-2',
        reportedUserStatus: UserStatus.BANNED,
        reason: UserReportReason.HARASSMENT,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.RESOLVED_ACTION_TAKEN,
        reviewedByAdminId: 'admin-ulid-1',
        reviewNotes: 'Verified abuse',
        reviewedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      service.reviewReport.mockResolvedValue(expected);

      // Act
      const result = await controller.review(
        'report-1',
        dto,
        { resolvedAdminUser: { id: 'admin-ulid-1' } } as never,
        'admin@breathaway.app',
      );

      // Assert
      expect(service.reviewReport).toHaveBeenCalledWith(
        'report-1',
        dto,
        'admin-ulid-1',
      );
      expect(result).toEqual(expected);
    });
  });
});
