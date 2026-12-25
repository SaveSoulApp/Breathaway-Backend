import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';

import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { ContextualLogger, LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';

/**
 * Health indicator verifying active Redis cache and token storage connectivity.
 *
 * Reports healthy with `{ enabled: false }` in non-production environments when
 * `REDIS_URL` is omitted, while failing readiness checks (`down`) in production
 * whenever Redis is unconfigured or unreachable.
 */
@Injectable()
export class RedisHealthIndicator {
  private readonly logger?: ContextualLogger;

  constructor(
    private readonly redisService: RedisService,
    private readonly healthIndicatorService: HealthIndicatorService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() loggerService?: LoggerService,
  ) {
    this.logger = loggerService?.forContext(RedisHealthIndicator.name);
  }

  /**
   * Pings the Redis instance to verify network connectivity and responsiveness.
   *
   * @param key - Unique indicator key (defaults to 'redis').
   * @returns HealthIndicatorResult indicating 'up' (or 'up' with enabled: false in non-prod) or 'down'.
   */
  async isHealthy(key: string = 'redis'): Promise<HealthIndicatorResult> {
    if (!this.redisService.isConfigured) {
      if (isProductionEnvironment(this.configService)) {
        this.logger?.error(
          'Redis readiness check failed: REDIS_URL missing in production',
          {
            step: 'redis_health_unconfigured_prod',
          },
        );
        return this.healthIndicatorService.check(key).down();
      }
      return this.healthIndicatorService.check(key).up({
        enabled: false,
      });
    }

    try {
      await this.redisService.ping();
      return this.healthIndicatorService.check(key).up();
    } catch (error) {
      this.logger?.warn('Redis health check failed', {
        step: 'redis_health_check_failed',
        err: serializeError(error),
      });
      return this.healthIndicatorService.check(key).down();
    }
  }
}
