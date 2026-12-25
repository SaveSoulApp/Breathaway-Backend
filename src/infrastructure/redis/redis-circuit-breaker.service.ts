import {
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { ContextualLogger, LoggerService } from '@core/logger';

export type RedisCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 15000;

/**
 * Thrown immediately in <1ms when the Redis circuit breaker is open, preventing
 * callers from blocking on repeated command timeouts during a Redis outage.
 *
 * Extends `ServiceUnavailableException` so fail-closed endpoints (OTPs, email
 * verification, forced DSAR regeneration) automatically return HTTP 503 while
 * fallback-capable callers catch and degrade gracefully.
 */
export class RedisCircuitOpenException extends ServiceUnavailableException {
  constructor(message = 'Redis temporarily unavailable (circuit open)') {
    super(message);
  }
}

/**
 * Lightweight shared circuit breaker protecting Redis consumers against latency
 * amplification when the Redis endpoint stalls or drops packets.
 *
 * Shared across `RedisService` and `ThrottlerStorageRedisService` so that once
 * consecutive failures trip the circuit open, throttlers, JWT cache lookups, and
 * refresh-rotation polling bypass Redis immediately during the cooldown window
 * instead of accumulating multi-second command timeouts per request.
 */
@Injectable()
export class RedisCircuitBreakerService {
  private readonly logger?: ContextualLogger;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  private circuitState: RedisCircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(
    @Optional() configService?: ConfigService,
    @Optional() loggerService?: LoggerService,
  ) {
    this.logger = loggerService?.forContext(RedisCircuitBreakerService.name);

    const rawThreshold = Number(
      configService?.get<number>(
        'REDIS_CIRCUIT_FAILURE_THRESHOLD',
        DEFAULT_FAILURE_THRESHOLD,
      ),
    );
    this.failureThreshold =
      Number.isFinite(rawThreshold) && rawThreshold >= 1
        ? rawThreshold
        : DEFAULT_FAILURE_THRESHOLD;

    const rawCooldown = Number(
      configService?.get<number>(
        'REDIS_CIRCUIT_COOLDOWN_MS',
        DEFAULT_COOLDOWN_MS,
      ),
    );
    this.cooldownMs =
      Number.isFinite(rawCooldown) && rawCooldown >= 1000
        ? rawCooldown
        : DEFAULT_COOLDOWN_MS;
  }

  /**
   * Returns the current circuit breaker state (`CLOSED`, `OPEN`, or `HALF_OPEN`).
   */
  get state(): RedisCircuitState {
    return this.circuitState;
  }

  /**
   * Returns whether a Redis command should be attempted right now.
   *
   * When `OPEN`, transitions to `HALF_OPEN` after `cooldownMs` and admits a single
   * probe request while rejecting concurrent callers immediately to prevent a
   * thundering herd against a recovering Redis instance.
   */
  canExecute(): boolean {
    if (this.circuitState === 'CLOSED') {
      return true;
    }

    if (this.circuitState === 'OPEN') {
      const elapsed = DateUtil.now().getTime() - this.openedAt;
      if (elapsed >= this.cooldownMs) {
        this.circuitState = 'HALF_OPEN';
        this.probeInFlight = true;
        this.logger?.log(
          'Redis circuit breaker entering half-open probe state',
          {
            step: 'redis_circuit_half_open',
            cooldownMs: this.cooldownMs,
          },
        );
        return true;
      }
      return false;
    }

    // HALF_OPEN: admit only one probe until it settles
    if (!this.probeInFlight) {
      this.probeInFlight = true;
      return true;
    }

    return false;
  }

  /**
   * Records a successful Redis operation and closes the circuit if degraded.
   */
  recordSuccess(): void {
    const wasDegraded = this.circuitState !== 'CLOSED';
    this.circuitState = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = 0;
    this.probeInFlight = false;

    if (wasDegraded) {
      this.logger?.log('Redis circuit breaker closed after healthy response', {
        step: 'redis_circuit_closed',
      });
    }
  }

  /**
   * Records a failed Redis operation and trips or re-opens the circuit once
   * consecutive failures reach `failureThreshold` (or on a failed half-open probe).
   */
  recordFailure(error: unknown): void {
    if (error instanceof RedisCircuitOpenException) {
      return;
    }

    this.probeInFlight = false;

    if (this.circuitState === 'HALF_OPEN') {
      this.circuitState = 'OPEN';
      this.openedAt = DateUtil.now().getTime();
      this.logger?.warn('Redis circuit breaker re-opened after probe failure', {
        step: 'redis_circuit_reopened',
        cooldownMs: this.cooldownMs,
        err: serializeError(error),
      });
      return;
    }

    if (this.circuitState === 'OPEN') {
      this.openedAt = DateUtil.now().getTime();
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = 'OPEN';
      this.openedAt = DateUtil.now().getTime();
      this.logger?.warn(
        'Redis circuit breaker opened due to consecutive failures',
        {
          step: 'redis_circuit_opened',
          consecutiveFailures: this.consecutiveFailures,
          cooldownMs: this.cooldownMs,
          err: serializeError(error),
        },
      );
    }
  }
}
