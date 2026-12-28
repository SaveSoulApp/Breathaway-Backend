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
 * Creates a memoized singleflight accessor for a lazily loaded NestJS module.
 * Caches the resolved `ModuleRef` after first load and clears the cached promise
 * if loading fails so subsequent requests can retry.
 */
export function createLazyModuleAccessor(
  lazyModuleLoader: LazyModuleLoader,
  resolveModule: () => Type<unknown> | Promise<Type<unknown>>,
): () => Promise<ModuleRef> {
  let moduleRefPromise: Promise<ModuleRef> | undefined;

  return () => {
    if (!moduleRefPromise) {
      moduleRefPromise = lazyModuleLoader
        .load(resolveModule)
        .catch((error: unknown) => {
          moduleRefPromise = undefined;
          throw error;
        });
    }

    return moduleRefPromise;
  };
}
