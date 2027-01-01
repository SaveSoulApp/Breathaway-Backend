import { InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';

import { AdminStepUpStoreService } from '../admin-step-up-store.service';

describe('AdminStepUpStoreService', () => {
  const mockLogger = {
    forContext: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  } as unknown as LoggerService;

  it('fails closed in production when Redis is not configured', async () => {
    const prodConfig = {
      get: jest.fn((key: string) =>
        key === 'NODE_ENV' ? 'production' : undefined,
      ),
    } as unknown as ConfigService;

    const store = new AdminStepUpStoreService(
      mockLogger,
      prodConfig,
      undefined,
    );

    await expect(
      store.savePendingEnrollment('sub-1', {
        encryptedSecret: 'enc:v1:...',
        expiresAtMs: Date.now() + 60_000,
        failedAttempts: 0,
      }),
    ).rejects.toThrow(InternalServerErrorException);

    await expect(store.getStepUpSession('hash-1')).rejects.toThrow(
      InternalServerErrorException,
    );
  });

  it('discards corrupted Redis JSON safely and deletes the key', async () => {
    const devConfig = {
      get: jest.fn(() => 'development'),
    } as unknown as ConfigService;

    const redis = {
      isConfigured: true,
      get: jest.fn().mockResolvedValue('{invalid-json'),
      set: jest.fn(),
      del: jest.fn().mockResolvedValue(1),
    } as unknown as RedisService;

    const store = new AdminStepUpStoreService(mockLogger, devConfig, redis);
    await expect(store.getStepUpSession('hash-1')).resolves.toBeNull();
    expect(redis.del).toHaveBeenCalledWith('admin:stepup:hash-1');
  });
});
