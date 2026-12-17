import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { LoggerService } from '@core/logger';

import { REDIS_CLIENT } from './redis.constants';

/**
 * Factory provider for the singleton Redis client connection pool.
 *
 * Configures lazy connection and bounded retries to prevent blocking
 * application startup or crashing container pods when Redis is temporarily
 * unavailable or optional.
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

    if (!redisUrl) {
      logger.warn(
        'REDIS_URL environment variable is not defined; Redis client is disabled',
      );
      return null;
    }

    const isProduction = isProductionEnvironment(config);
    if (isProduction && !redisUrl.toLowerCase().startsWith('rediss://')) {
      throw new Error(
        'Insecure Redis URL in production: REDIS_URL must use rediss:// (TLS)',
      );
    }

    const connectTimeout = Number(
      config.get<number>('REDIS_CONNECT_TIMEOUT_MS', 5000),
    );
    const commandTimeout = Number(
      config.get<number>('REDIS_COMMAND_TIMEOUT_MS', 3000),
    );

    const client = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      ...(redisUrl.toLowerCase().startsWith('rediss://') && {
        tls: { rejectUnauthorized: true },
      }),
      connectTimeout:
        Number.isFinite(connectTimeout) && connectTimeout > 0
          ? connectTimeout
          : 5000,
      commandTimeout:
        Number.isFinite(commandTimeout) && commandTimeout > 0
          ? commandTimeout
          : 3000,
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
