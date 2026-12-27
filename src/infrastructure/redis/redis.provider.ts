import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { LoggerService } from '@core/logger';

import { REDIS_CLIENT } from './redis.constants';

const DEFAULT_REDIS_CONNECT_TIMEOUT_MS = 1500;
const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 2000;

/**
 * Bounded reconnect backoff capping retries at 5s per attempt to prevent tight
 * reconnect loops against unreachable Redis endpoints.
 */
export const redisRetryStrategy = (times: number): number =>
  Math.min(times * 200, 5000);

/**
 * Factory provider for the singleton Redis client connection pool.
 *
 * Configures lazy connection, fail-fast timeouts (`connectTimeout < commandTimeout`),
 * and zero per-request command retries to prevent latency amplification when Redis
 * is temporarily unreachable.
 */
export const redisProvider: Provider = {
  provide: REDIS_CLIENT,
  inject: [ConfigService, LoggerService],
  useFactory: (
    config: ConfigService,
    loggerService: LoggerService,
  ): Redis | null => {
    const logger = loggerService.forContext('RedisModule');
    const redisUrl = config.get<string>('REDIS_URL');
    const isProduction = isProductionEnvironment(config);

    if (!redisUrl) {
      if (isProduction) {
        throw new Error(
          'REDIS_URL environment variable is required in production',
        );
      }
      logger.warn(
        'REDIS_URL environment variable is not defined; Redis client is disabled',
      );
      return null;
    }

    if (isProduction && !redisUrl.toLowerCase().startsWith('rediss://')) {
      throw new Error(
        'Insecure Redis URL in production: REDIS_URL must use rediss:// (TLS)',
      );
    }

    const rawConnectTimeout = Number(
      config.get<number>(
        'REDIS_CONNECT_TIMEOUT_MS',
        DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
      ),
    );
    const rawCommandTimeout = Number(
      config.get<number>(
        'REDIS_COMMAND_TIMEOUT_MS',
        DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
      ),
    );

    const connectTimeout =
      Number.isFinite(rawConnectTimeout) && rawConnectTimeout > 0
        ? rawConnectTimeout
        : DEFAULT_REDIS_CONNECT_TIMEOUT_MS;
    const commandTimeout =
      Number.isFinite(rawCommandTimeout) && rawCommandTimeout > 0
        ? rawCommandTimeout
        : DEFAULT_REDIS_COMMAND_TIMEOUT_MS;

    if (connectTimeout >= commandTimeout) {
      logger.warn(
        'REDIS_CONNECT_TIMEOUT_MS should be shorter than REDIS_COMMAND_TIMEOUT_MS to fail fast on socket setup',
        {
          step: 'redis_timeout_config_warning',
          connectTimeout,
          commandTimeout,
        },
      );
    }

    const client = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableReadyCheck: true,
      retryStrategy: redisRetryStrategy,
      ...(redisUrl.toLowerCase().startsWith('rediss://') && {
        tls: { rejectUnauthorized: true },
      }),
      connectTimeout,
      commandTimeout,
      keepAlive: 10000,
    });

    client.on('error', (err) => {
      logger.error('Redis client connection error', {
        step: 'redis_client_error',
        err: serializeError(err),
      });
    });

    return client;
  },
};
