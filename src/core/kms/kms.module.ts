import { Inject, Module, OnModuleDestroy, Provider } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';

import { CloudKmsKeyManager } from './cloud-kms-key-manager.service';
import { GcpSecretsKeyManager } from './gcp-secrets-key-manager.service';
import type { IKeyManager } from './key-manager.interface';

const keyManagerProvider: Provider = {
  provide: 'KEY_MANAGER',
  inject: [ConfigService, ModuleRef],
  useFactory: async (configService: ConfigService, moduleRef: ModuleRef) => {
    const useCloud =
      configService.get<string>('USE_GOOGLE_CLOUD_KMS') === 'true';
    return useCloud
      ? moduleRef.create(CloudKmsKeyManager)
      : moduleRef.create(GcpSecretsKeyManager);
  },
};

/**
 * Provides cryptographic key management services for envelope encryption workflows.
 *
 * Dynamically instantiates only the selected `IKeyManager` (`CloudKmsKeyManager` or
 * `GcpSecretsKeyManager`) based on `USE_GOOGLE_CLOUD_KMS` via `ModuleRef` and forwards
 * shutdown hooks cleanly.
 *
 * Exports:
 *   - KEY_MANAGER: A custom provider token exposing the chosen `IKeyManager` implementation.
 */
@Module({
  imports: [ConfigModule],
  providers: [keyManagerProvider],
  exports: ['KEY_MANAGER'],
})
export class KmsModule implements OnModuleDestroy {
  constructor(
    @Inject('KEY_MANAGER')
    private readonly keyManager: IKeyManager & Partial<OnModuleDestroy>,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.keyManager.onModuleDestroy?.();
  }
}
