import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { PrismaService } from '@infrastructure/database/prisma.service';

import { DatabaseHealthIndicator } from '../indicators/database.health';

describe('DatabaseHealthIndicator', () => {
  let indicator: DatabaseHealthIndicator;
  let mockPrisma: { $queryRaw: jest.Mock; getPoolStatus: jest.Mock };
  let mockHealthIndicatorService: { check: jest.Mock };

  beforeEach(async () => {
    mockPrisma = {
      $queryRaw: jest.fn(),
      getPoolStatus: jest.fn().mockReturnValue({
        totalCount: 2,
        idleCount: 2,
        activeCount: 0,
        waitingCount: 0,
        max: 4,
        utilizationPercent: 0,
      }),
    };

    mockHealthIndicatorService = {
      check: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DatabaseHealthIndicator,
        { provide: PrismaService, useValue: mockPrisma },
        {
          provide: HealthIndicatorService,
          useValue: mockHealthIndicatorService,
        },
      ],
    }).compile();

    indicator = module.get<DatabaseHealthIndicator>(DatabaseHealthIndicator);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return up status without pool telemetry when prisma $queryRaw succeeds', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ 1: 1 }]);
    const mockUpResult = {
      database: {
        status: 'up',
      },
    };
    const upMock = jest.fn().mockReturnValue(mockUpResult);
    mockHealthIndicatorService.check.mockReturnValue({
      up: upMock,
      down: jest.fn(),
    });

    const result = await indicator.isHealthy('database');

    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    expect(mockPrisma.getPoolStatus).not.toHaveBeenCalled();
    expect(mockHealthIndicatorService.check).toHaveBeenCalledWith('database');
    expect(upMock).toHaveBeenCalledWith();
    expect(result).toEqual(mockUpResult);
  });

  it('should return sanitized down status without internal error message when prisma $queryRaw fails', async () => {
    const dbError = new Error('Connection pool exhausted');
    mockPrisma.$queryRaw.mockRejectedValue(dbError);
    const mockDownResult = {
      database: { status: 'down' },
    };
    const downMock = jest.fn().mockReturnValue(mockDownResult);
    mockHealthIndicatorService.check.mockReturnValue({
      up: jest.fn(),
      down: downMock,
    });

    const result = await indicator.isHealthy('database');

    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    expect(mockHealthIndicatorService.check).toHaveBeenCalledWith('database');
    expect(downMock).toHaveBeenCalledWith();
    expect(result).toEqual(mockDownResult);
  });
});
