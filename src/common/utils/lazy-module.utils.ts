import type { Type } from '@nestjs/common';
import type { LazyModuleLoader, ModuleRef } from '@nestjs/core';

/**
 * Normalizes dynamic `import()` namespaces from compiled CJS modules bundled
 * into ESM chunks, where named exports sit on `mod.default` alongside `[Module]`.
 */
export function unwrapModuleExports<T extends object>(
  mod: T | { default: T },
): T {
  if ('default' in mod && mod.default && typeof mod.default === 'object') {
    return { ...mod.default, ...mod };
  }
  return mod as T;
}

/**
 * Creates a memoized singleflight accessor for services exposed by a lazily loaded
 * NestJS module, caching both the resolved exports and `ModuleRef` together so the
 * dynamic module loader is only invoked once.
 */
export function createLazyServiceAccessor<TExports extends object>(
  lazyModuleLoader: LazyModuleLoader,
  loadExports: () => TExports | Promise<TExports>,
  selectModule: (exports: TExports) => Type<unknown>,
): <TService>(
  selectToken: (exports: TExports) => Type<TService>,
) => Promise<TService> {
  let statePromise:
    | Promise<{ moduleRef: ModuleRef; exports: TExports }>
    | undefined;

  return async <TService>(
    selectToken: (exports: TExports) => Type<TService>,
  ): Promise<TService> => {
    if (!statePromise) {
      statePromise = (async () => {
        const exports = await loadExports();
        const moduleRef = await lazyModuleLoader.load(() =>
          selectModule(exports),
        );
        return { moduleRef, exports };
      })().catch((error: unknown) => {
        statePromise = undefined;
        throw error;
      });
    }

    const { moduleRef, exports } = await statePromise;
    return moduleRef.get<TService>(selectToken(exports), { strict: false });
  };
}

/**
 * Lazily instantiates an external SDK client on first use and exposes `current()`
 * so shutdown hooks can close the client only if it was initialized.
 */
export function createLazyClientAccessor<TClient>(factory: () => TClient): {
  get: () => TClient;
  current: () => TClient | undefined;
} {
  let instance: TClient | undefined;

  return {
    get: () => {
      if (!instance) {
        instance = factory();
      }
      return instance;
    },
    current: () => instance,
  };
}
