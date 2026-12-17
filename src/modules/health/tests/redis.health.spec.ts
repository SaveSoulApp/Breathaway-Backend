import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { RedisService } from '@infrastructure/redis';

import { RedisHealthIndicator } from '../indicators/redis.health';

describe('RedisHealthIndicator', () => {
  let indicator: RedisHealthIndicator;
  let mockRedisService: { isConfigured: boolean; ping: jest.Mock };
  let healthIndicatorService: { check: jest.Mock };

  const createIndicator = async (isConfigured: boolean) => {
    mockRedisService = {
      isConfigured,
      ping: jest.fn(),
    };
    healthIndicatorService = {
      check: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RedisHealthIndicator,
        { provide: RedisService, useValue: mockRedisService },
        {
          provide: HealthIndicatorService,
          useValue: healthIndicatorService,
        },
      ],
    }).compile();

    return module.get<RedisHealthIndicator>(RedisHealthIndicator);
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return up status with enabled: false when redis is not configured', async () => {
    indicator = await createIndicator(false);

    const mockDisabledResult = {
      redis: {
        status: 'up',
        enabled: false,
      },
    };
    const upMock = jest.fn().mockReturnValue(mockDisabledResult);
    healthIndicatorService.check.mockReturnValue({
      up: upMock,
      down: jest.fn(),
    });

    const result = await indicator.isHealthy('redis');

    expect(healthIndicatorService.check).toHaveBeenCalledWith('redis');
    expect(upMock).toHaveBeenCalledWith({ enabled: false });
    expect(result).toEqual(mockDisabledResult);
    expect(mockRedisService.ping).not.toHaveBeenCalled();
  });

  it('should return up status when redis ping succeeds', async () => {
    indicator = await createIndicator(true);
    mockRedisService.ping.mockResolvedValue('PONG');

    const mockUpResult = { redis: { status: 'up' } };
    healthIndicatorService.check.mockReturnValue({
      up: jest.fn().mockReturnValue(mockUpResult),
      down: jest.fn(),
    });

    const result = await indicator.isHealthy('redis');

    expect(mockRedisService.ping).toHaveBeenCalledTimes(1);
    expect(healthIndicatorService.check).toHaveBeenCalledWith('redis');
    expect(result).toEqual(mockUpResult);
  });

  it('should return sanitized down status without internal error message when redis ping throws', async () => {
    indicator = await createIndicator(true);
    const redisError = new Error('Connection refused');
    mockRedisService.ping.mockRejectedValue(redisError);

    const mockDownResult = {
      redis: { status: 'down' },
    };
    const downMock = jest.fn().mockReturnValue(mockDownResult);
    healthIndicatorService.check.mockReturnValue({
      up: jest.fn(),
      down: downMock,
    });

    const result = await indicator.isHealthy('redis');

    expect(mockRedisService.ping).toHaveBeenCalledTimes(1);
    expect(healthIndicatorService.check).toHaveBeenCalledWith('redis');
    expect(downMock).toHaveBeenCalledWith();
    expect(result).toEqual(mockDownResult);
  });
});
