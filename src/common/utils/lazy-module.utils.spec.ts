import type { Type } from '@nestjs/common';
import type { LazyModuleLoader, ModuleRef } from '@nestjs/core';

import {
  createLazyClientAccessor,
  createLazyServiceAccessor,
  unwrapModuleExports,
} from './lazy-module.utils';

describe('lazy-module.utils', () => {
  describe('unwrapModuleExports', () => {
    it('returns plain CJS exports unchanged when default is absent', () => {
      const exportsObj = { FooModule: class FooModule {} };
      expect(unwrapModuleExports(exportsObj)).toEqual(exportsObj);
    });

    it('merges ESM default object exports into top-level namespace', () => {
      class BarModule {}
      class BarService {}
      const wrapped = { default: { BarModule, BarService } };

      const result = unwrapModuleExports(wrapped);
      expect(result.BarModule).toBe(BarModule);
      expect(result.BarService).toBe(BarService);
    });

    it('logs and throws when module namespace is null or non-object', () => {
      const logger = { error: jest.fn() };

      expect(() =>
        unwrapModuleExports(null as unknown as object, 'BrokenMod', logger),
      ).toThrow('Failed to unwrap lazy module "BrokenMod"');
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('BrokenMod'),
        expect.objectContaining({
          step: 'unwrap_module_exports_invalid_namespace',
          contextName: 'BrokenMod',
        }),
      );
    });

    it('logs and throws when mod.default is non-object (malformed interop)', () => {
      const logger = { error: jest.fn() };

      expect(() =>
        unwrapModuleExports(
          { default: 'not-an-object' } as unknown as object,
          'BadDefaultMod',
          logger,
        ),
      ).toThrow(
        'Malformed default export while loading lazy module "BadDefaultMod"',
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('BadDefaultMod'),
        expect.objectContaining({
          step: 'unwrap_module_exports_invalid_default',
          contextName: 'BadDefaultMod',
        }),
      );
    });

    it('logs and throws when resolved module has zero exports', () => {
      const logger = { error: jest.fn() };

      expect(() => unwrapModuleExports({}, 'EmptyMod', logger)).toThrow(
        'Lazy module "EmptyMod" resolved with no exports',
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('EmptyMod'),
        expect.objectContaining({
          step: 'unwrap_module_exports_empty',
          contextName: 'EmptyMod',
        }),
      );
    });
  });

  describe('createLazyServiceAccessor', () => {
    class MockModule {}
    class MockServiceA {}
    class MockServiceB {}

    it('caches module exports and ModuleRef across multiple calls and resolves tokens', async () => {
      const serviceAInstance = new MockServiceA();
      const serviceBInstance = new MockServiceB();

      const mockModuleRef = {
        get: jest.fn((token: Type<unknown>) => {
          if (token === MockServiceA) return serviceAInstance;
          if (token === MockServiceB) return serviceBInstance;
          return undefined;
        }),
      } as unknown as ModuleRef;

      const lazyModuleLoader = {
        load: jest.fn().mockResolvedValue(mockModuleRef),
      } as unknown as LazyModuleLoader;

      const loadExports = jest.fn().mockResolvedValue({
        MockModule,
        MockServiceA,
        MockServiceB,
      });

      const getService = createLazyServiceAccessor(
        lazyModuleLoader,
        loadExports,
        (m) => m.MockModule,
      );

      const resolvedA = await getService((m) => m.MockServiceA);
      const resolvedB = await getService((m) => m.MockServiceB);

      expect(resolvedA).toBe(serviceAInstance);
      expect(resolvedB).toBe(serviceBInstance);
      expect(loadExports).toHaveBeenCalledTimes(1);
      expect(lazyModuleLoader.load).toHaveBeenCalledTimes(1);
    });

    it('clears cached promise on failure so subsequent invocations can retry', async () => {
      const serviceAInstance = new MockServiceA();
      const mockModuleRef = {
        get: jest.fn().mockReturnValue(serviceAInstance),
      } as unknown as ModuleRef;

      const lazyModuleLoader = {
        load: jest
          .fn()
          .mockRejectedValueOnce(new Error('transient load error'))
          .mockResolvedValueOnce(mockModuleRef),
      } as unknown as LazyModuleLoader;

      const loadExports = jest.fn().mockResolvedValue({
        MockModule,
        MockServiceA,
      });

      const getService = createLazyServiceAccessor(
        lazyModuleLoader,
        loadExports,
        (m) => m.MockModule,
      );

      await expect(getService((m) => m.MockServiceA)).rejects.toThrow(
        'transient load error',
      );
      await expect(getService((m) => m.MockServiceA)).resolves.toBe(
        serviceAInstance,
      );
      expect(lazyModuleLoader.load).toHaveBeenCalledTimes(2);
    });

    it('logs and throws when module selector returns undefined', async () => {
      const logger = { error: jest.fn() };
      const lazyModuleLoader = {
        load: jest.fn(),
      } as unknown as LazyModuleLoader;

      const getService = createLazyServiceAccessor(
        lazyModuleLoader,
        async () => ({ WrongExport: MockModule }),
        (m) => (m as unknown as { MissingModule: Type<unknown> }).MissingModule,
        { logger, contextName: 'MissingWorkerModule' },
      );

      await expect(getService(() => MockServiceA)).rejects.toThrow(
        'Invalid lazy module export in "MissingWorkerModule"',
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('MissingWorkerModule'),
        expect.objectContaining({
          step: 'lazy_load_module_invalid',
          contextName: 'MissingWorkerModule',
          availableKeys: ['WrongExport'],
        }),
      );
    });

    it('logs and throws when service token selector returns undefined or instance is missing', async () => {
      const logger = { error: jest.fn() };
      const mockModuleRef = {
        get: jest.fn().mockReturnValue(undefined),
      } as unknown as ModuleRef;

      const lazyModuleLoader = {
        load: jest.fn().mockResolvedValue(mockModuleRef),
      } as unknown as LazyModuleLoader;

      const getService = createLazyServiceAccessor(
        lazyModuleLoader,
        async () => ({ MockModule, MockServiceA }),
        (m) => m.MockModule,
        { logger, contextName: 'MockWorkerModule' },
      );

      await expect(
        getService(
          (m) =>
            (m as unknown as { MissingService: Type<MockServiceA> })
              .MissingService,
        ),
      ).rejects.toThrow('Invalid lazy service token in "MockWorkerModule"');
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('MockWorkerModule'),
        expect.objectContaining({
          step: 'lazy_load_service_token_invalid',
          contextName: 'MockWorkerModule',
        }),
      );

      await expect(getService((m) => m.MockServiceA)).rejects.toThrow(
        'Lazy service "MockServiceA" was not found in loaded module "MockWorkerModule"',
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('MockServiceA'),
        expect.objectContaining({
          step: 'lazy_load_service_not_found',
          contextName: 'MockWorkerModule',
          serviceName: 'MockServiceA',
        }),
      );
    });
  });

  describe('createLazyClientAccessor', () => {
    it('creates client once on first get() and exposes current()', () => {
      const fakeClient = { close: jest.fn() };
      const factory = jest.fn().mockReturnValue(fakeClient);
      const accessor = createLazyClientAccessor(factory);

      expect(accessor.current()).toBeUndefined();
      expect(factory).not.toHaveBeenCalled();

      expect(accessor.get()).toBe(fakeClient);
      expect(accessor.get()).toBe(fakeClient);
      expect(accessor.current()).toBe(fakeClient);
      expect(factory).toHaveBeenCalledTimes(1);
    });
  });
});
