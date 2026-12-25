import { ConfigService } from '@nestjs/config';

import { DateUtil } from '@common/utils/date.utils';
import { LoggerService } from '@core/logger';

import {
  RedisCircuitBreakerService,
  RedisCircuitOpenException,
} from '../redis-circuit-breaker.service';

describe('RedisCircuitBreakerService', () => {
  let mockLogger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let mockLoggerService: { forContext: jest.Mock };

  const createBreaker = (
    threshold = 2,
    cooldownMs = 15000,
  ): RedisCircuitBreakerService => {
    const configService = {
      get: jest.fn((key: string, defaultVal?: unknown) => {
        if (key === 'REDIS_CIRCUIT_FAILURE_THRESHOLD') return threshold;
        if (key === 'REDIS_CIRCUIT_COOLDOWN_MS') return cooldownMs;
        return defaultVal;
      }),
    } as unknown as ConfigService;

    return new RedisCircuitBreakerService(
      configService,
      mockLoggerService as unknown as LoggerService,
    );
  };

  beforeEach(() => {
    mockLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    mockLoggerService = {
      forContext: jest.fn().mockReturnValue(mockLogger),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('starts in CLOSED state and permits execution', () => {
    // Arrange
    const breaker = createBreaker();

    // Act & Assert
    expect(breaker.state).toBe('CLOSED');
    expect(breaker.canExecute()).toBe(true);
  });

  it('resets consecutive failures on success before threshold is reached', () => {
    // Arrange
    const breaker = createBreaker(2, 15000);

    // Act
    breaker.recordFailure(new Error('ETIMEDOUT'));
    expect(breaker.state).toBe('CLOSED');
    breaker.recordSuccess();
    breaker.recordFailure(new Error('ETIMEDOUT'));

    // Assert
    expect(breaker.state).toBe('CLOSED');
    expect(breaker.canExecute()).toBe(true);
  });

  it('opens circuit after threshold consecutive failures and fast-rejects during cooldown', () => {
    // Arrange
    jest.spyOn(DateUtil, 'now').mockReturnValue(new Date(100000));
    const breaker = createBreaker(2, 15000);

    // Act
    breaker.recordFailure(new Error('ETIMEDOUT'));
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure(new Error('ETIMEDOUT'));

    // Assert
    expect(breaker.state).toBe('OPEN');
    expect(breaker.canExecute()).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Redis circuit breaker opened due to consecutive failures',
      expect.objectContaining({
        step: 'redis_circuit_opened',
        consecutiveFailures: 2,
        cooldownMs: 15000,
      }),
    );
  });

  it('transitions to HALF_OPEN with single-probe gating after cooldown elapses and closes on success', () => {
    // Arrange
    const nowSpy = jest
      .spyOn(DateUtil, 'now')
      .mockReturnValue(new Date(100000));
    const breaker = createBreaker(2, 15000);
    breaker.recordFailure(new Error('ETIMEDOUT'));
    breaker.recordFailure(new Error('ETIMEDOUT'));
    expect(breaker.canExecute()).toBe(false);

    // Act: advance past cooldown
    nowSpy.mockReturnValue(new Date(115000));
    const firstProbe = breaker.canExecute();
    const concurrentSecondCaller = breaker.canExecute();

    // Assert: single probe admitted, concurrent callers rejected until probe resolves
    expect(firstProbe).toBe(true);
    expect(concurrentSecondCaller).toBe(false);
    expect(breaker.state).toBe('HALF_OPEN');

    // Act: probe succeeds
    breaker.recordSuccess();

    // Assert: circuit closes and admits traffic normally
    expect(breaker.state).toBe('CLOSED');
    expect(breaker.canExecute()).toBe(true);
    expect(mockLogger.log).toHaveBeenCalledWith(
      'Redis circuit breaker closed after healthy response',
      expect.objectContaining({ step: 'redis_circuit_closed' }),
    );
  });

  it('re-opens circuit if HALF_OPEN probe fails', () => {
    // Arrange
    const nowSpy = jest
      .spyOn(DateUtil, 'now')
      .mockReturnValue(new Date(100000));
    const breaker = createBreaker(2, 15000);
    breaker.recordFailure(new Error('ETIMEDOUT'));
    breaker.recordFailure(new Error('ETIMEDOUT'));

    nowSpy.mockReturnValue(new Date(115000));
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.state).toBe('HALF_OPEN');

    // Act: probe fails
    breaker.recordFailure(new Error('ECONNREFUSED'));

    // Assert
    expect(breaker.state).toBe('OPEN');
    expect(breaker.canExecute()).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Redis circuit breaker re-opened after probe failure',
      expect.objectContaining({ step: 'redis_circuit_reopened' }),
    );
  });

  it('ignores RedisCircuitOpenException inside recordFailure', () => {
    // Arrange
    const breaker = createBreaker(1, 15000);

    // Act
    breaker.recordFailure(new RedisCircuitOpenException());

    // Assert
    expect(breaker.state).toBe('CLOSED');
    expect(breaker.canExecute()).toBe(true);
  });

  it('does not reset OPEN cooldown when additional failures occur while circuit is OPEN', () => {
    // Arrange
    const nowSpy = jest
      .spyOn(DateUtil, 'now')
      .mockReturnValue(new Date(100000));
    const breaker = createBreaker(2, 15000);
    breaker.recordFailure(new Error('ETIMEDOUT'));
    breaker.recordFailure(new Error('ETIMEDOUT'));
    expect(breaker.state).toBe('OPEN');

    // Act: failing /ready ping at +10s should not postpone HALF_OPEN past +15s
    nowSpy.mockReturnValue(new Date(110000));
    breaker.recordFailure(new Error('ETIMEDOUT'));
    expect(breaker.canExecute()).toBe(false);

    nowSpy.mockReturnValue(new Date(115000));

    // Assert
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.state).toBe('HALF_OPEN');
  });
});
