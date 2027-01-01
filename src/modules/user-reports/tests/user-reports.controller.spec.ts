import { GUARDS_METADATA } from '@nestjs/common/constants';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { UserReportReason, UserReportStatus } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { JwtAuthGuard } from '@common/guards';
import { DateUtil } from '@common/utils/date.utils';
import { LoggerService } from '@core/logger';

import { UserReportsController } from '../user-reports.controller';
import { UserReportsService } from '../user-reports.service';

describe('UserReportsController', () => {
  let controller: UserReportsController;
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
      create: jest.fn(),
      findAllForUser: jest.fn(),
      findOneForUser: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserReportsController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: UserReportsService, useValue: mockService },
      ],
    }).compile();

    controller = module.get<UserReportsController>(UserReportsController);
    service = module.get(UserReportsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('enforces JwtAuthGuard at class level', () => {
    // Arrange & Act
    const guards = Reflect.getMetadata(GUARDS_METADATA, UserReportsController);

    // Assert
    expect(guards).toContain(JwtAuthGuard);
  });

  describe('create', () => {
    it('delegates to UserReportsService.create with authenticated userId', async () => {
      // Arrange
      const userId = 'user-1';
      const dto = {
        reportedUserId: 'user-2',
        reason: UserReportReason.HARASSMENT,
      };
      const expected = {
        id: 'report-1',
        reportedUserId: 'user-2',
        reason: UserReportReason.HARASSMENT,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.PENDING,
        createdAt: DateUtil.now(),
        updatedAt: DateUtil.now(),
      };
      service.create.mockResolvedValue(expected);

      // Act
      const result = await controller.create(userId, dto);

      // Assert
      expect(service.create).toHaveBeenCalledWith(userId, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('findAll', () => {
    it('delegates to UserReportsService.findAllForUser', async () => {
      // Arrange
      const userId = 'user-1';
      const query = { page: 1, limit: 20 };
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
      service.findAllForUser.mockResolvedValue(expected);

      // Act
      const result = await controller.findAll(userId, query);

      // Assert
      expect(service.findAllForUser).toHaveBeenCalledWith(userId, query);
      expect(result).toEqual(expected);
    });
  });

  describe('findOne', () => {
    it('delegates to UserReportsService.findOneForUser', async () => {
      // Arrange
      const userId = 'user-1';
      const reportId = 'report-1';
      const expected = {
        id: reportId,
        reportedUserId: 'user-2',
        reason: UserReportReason.SPAM,
        description: null,
        roomId: null,
        messageId: null,
        status: UserReportStatus.PENDING,
        createdAt: DateUtil.now(),
        updatedAt: DateUtil.now(),
      };
      service.findOneForUser.mockResolvedValue(expected);

      // Act
      const result = await controller.findOne(userId, reportId);

      // Assert
      expect(service.findOneForUser).toHaveBeenCalledWith(reportId, userId);
      expect(result).toEqual(expected);
    });
  });
});
