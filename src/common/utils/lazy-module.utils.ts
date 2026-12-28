import type { Type } from '@nestjs/common';
import type { LazyModuleLoader, ModuleRef } from '@nestjs/core';

export interface LazyLoaderLogger {
  error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface LazyServiceAccessorOptions {
  logger?: LazyLoaderLogger;
  contextName?: string;
}

/**
 * Normalizes dynamic `import()` namespaces from compiled CJS modules bundled
 * into ESM chunks, where named exports sit on `mod.default` alongside `[Module]`.
 *
 * Logs and throws explicit errors if `mod` or `mod.default` has a malformed shape
 * so bundle/interop breakages surface cleanly instead of failing opaquely downstream.
 */
export function unwrapModuleExports<T extends object>(
  mod: T | { default: T },
  contextName: string = 'LazyModule',
  logger?: LazyLoaderLogger,
): T {
  if (!mod || typeof mod !== 'object') {
    const message = `Failed to unwrap lazy module "${contextName}": expected object namespace, received ${typeof mod}`;
    logger?.error(message, {
      step: 'unwrap_module_exports_invalid_namespace',
      contextName,
      receivedType: typeof mod,
    });
    throw new Error(message);
  }

  if ('default' in mod) {
    const defaultExport = (mod as { default: unknown }).default;
    if (defaultExport !== undefined) {
      if (!defaultExport || typeof defaultExport !== 'object') {
        const message = `Malformed default export while loading lazy module "${contextName}": expected object, received ${defaultExport === null ? 'null' : typeof defaultExport}`;
        logger?.error(message, {
          step: 'unwrap_module_exports_invalid_default',
          contextName,
          defaultType: defaultExport === null ? 'null' : typeof defaultExport,
        });
        throw new Error(message);
      }

      return { ...(defaultExport as T), ...mod };
    }
  }

  const keys = Object.keys(mod);
  if (keys.length === 0) {
    const message = `Lazy module "${contextName}" resolved with no exports (missing default and named exports)`;
    logger?.error(message, {
      step: 'unwrap_module_exports_empty',
      contextName,
    });
    throw new Error(message);
  }

  return mod as T;
}

/**
 * Creates a memoized singleflight accessor for services exposed by a lazily loaded
 * NestJS module, caching both the resolved exports and `ModuleRef` together so the
 * dynamic module loader is only invoked once. Validates module and service tokens
 * explicitly and logs diagnostic metadata on failure.
 */
export function createLazyServiceAccessor<TExports extends object>(
  lazyModuleLoader: LazyModuleLoader,
  loadExports: () => TExports | Promise<TExports>,
  selectModule: (exports: TExports) => Type<unknown>,
  options?: LazyServiceAccessorOptions,
): <TService>(
  selectToken: (exports: TExports) => Type<TService>,
) => Promise<TService> {
  const contextName = options?.contextName ?? 'LazyModule';
  const logger = options?.logger;
  let statePromise:
    | Promise<{ moduleRef: ModuleRef; exports: TExports }>
    | undefined;

  return async <TService>(
    selectToken: (exports: TExports) => Type<TService>,
  ): Promise<TService> => {
    if (!statePromise) {
      statePromise = (async () => {
        const exports = await loadExports();
        const moduleClass = selectModule(exports);
        if (typeof moduleClass !== 'function') {
          const availableKeys =
            exports && typeof exports === 'object' ? Object.keys(exports) : [];
          const message = `Invalid lazy module export in "${contextName}": module selector did not resolve to a class constructor`;
          logger?.error(message, {
            step: 'lazy_load_module_invalid',
            contextName,
            availableKeys,
          });
          throw new Error(message);
        }

        const moduleRef = await lazyModuleLoader.load(() => moduleClass);
        return { moduleRef, exports };
      })().catch((error: unknown) => {
        statePromise = undefined;
        throw error;
      });
    }

    const { moduleRef, exports } = await statePromise;
    const serviceToken = selectToken(exports);
    if (typeof serviceToken !== 'function') {
      const availableKeys =
        exports && typeof exports === 'object' ? Object.keys(exports) : [];
      const message = `Invalid lazy service token in "${contextName}": service selector did not resolve to a class constructor`;
      logger?.error(message, {
        step: 'lazy_load_service_token_invalid',
        contextName,
        availableKeys,
      });
      throw new Error(message);
    }

    const instance = moduleRef.get<TService>(serviceToken, { strict: false });
    if (!instance) {
      const message = `Lazy service "${serviceToken.name || 'UnknownService'}" was not found in loaded module "${contextName}"`;
      logger?.error(message, {
        step: 'lazy_load_service_not_found',
        contextName,
        serviceName: serviceToken.name,
      });
      throw new Error(message);
    }

    return instance;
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
