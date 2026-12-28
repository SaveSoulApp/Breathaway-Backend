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
