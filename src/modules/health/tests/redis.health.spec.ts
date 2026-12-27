import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';

import { RedisHealthIndicator } from '../indicators/redis.health';

describe('RedisHealthIndicator', () => {
  let indicator: RedisHealthIndicator;
  let mockRedisService: { isConfigured: boolean; ping: jest.Mock };
  let healthIndicatorService: { check: jest.Mock };
  let mockLogger: { warn: jest.Mock; error: jest.Mock };

  const createIndicator = async (
    isConfigured: boolean,
    env: { NODE_ENV?: string; DEPLOYMENT_ENV?: string } = {
      NODE_ENV: 'development',
    },
  ) => {
    mockRedisService = {
      isConfigured,
      ping: jest.fn(),
    };
    healthIndicatorService = {
      check: jest.fn(),
    };
    mockLogger = {
      warn: jest.fn(),
      error: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'NODE_ENV') return env.NODE_ENV;
        if (key === 'DEPLOYMENT_ENV') return env.DEPLOYMENT_ENV;
        return undefined;
      }),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue(mockLogger),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RedisHealthIndicator,
        { provide: RedisService, useValue: mockRedisService },
        {
          provide: HealthIndicatorService,
          useValue: healthIndicatorService,
        },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: LoggerService, useValue: mockLoggerService },
      ],
    }).compile();

    return module.get<RedisHealthIndicator>(RedisHealthIndicator);
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return up status with enabled: false when redis is not configured in non-production', async () => {
    indicator = await createIndicator(false, { NODE_ENV: 'development' });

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

  it('should return down status when redis is not configured in NODE_ENV=production', async () => {
    indicator = await createIndicator(false, { NODE_ENV: 'production' });

    const mockDownResult = { redis: { status: 'down' } };
    const downMock = jest.fn().mockReturnValue(mockDownResult);
    healthIndicatorService.check.mockReturnValue({
      up: jest.fn(),
      down: downMock,
    });

    const result = await indicator.isHealthy('redis');

    expect(downMock).toHaveBeenCalledWith();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Redis readiness check failed: REDIS_URL missing in production',
      expect.objectContaining({ step: 'redis_health_unconfigured_prod' }),
    );
    expect(result).toEqual(mockDownResult);
    expect(mockRedisService.ping).not.toHaveBeenCalled();
  });

  it('should return down status when redis is not configured in DEPLOYMENT_ENV=production', async () => {
    indicator = await createIndicator(false, {
      NODE_ENV: 'development',
      DEPLOYMENT_ENV: 'production',
    });

    const mockDownResult = { redis: { status: 'down' } };
    const downMock = jest.fn().mockReturnValue(mockDownResult);
    healthIndicatorService.check.mockReturnValue({
      up: jest.fn(),
      down: downMock,
    });

    const result = await indicator.isHealthy('redis');

    expect(downMock).toHaveBeenCalledWith();
    expect(result).toEqual(mockDownResult);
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

  it('should log warning and return sanitized down status without internal error message when redis ping throws', async () => {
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
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Redis health check failed',
      expect.objectContaining({
        step: 'redis_health_check_failed',
      }),
    );
    expect(result).toEqual(mockDownResult);
  });
});
