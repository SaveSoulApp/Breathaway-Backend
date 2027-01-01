import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swc from '@swc/core';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const srcDir = path.join(projectRoot, 'src');
const distDir = path.join(projectRoot, 'dist');
const outDir = path.join(distDir, 'bundle');

/**
 * Discovers all `*-worker.module.ts` entrypoints under `src/modules/` so new
 * lazily loaded worker modules are automatically code-split without manual
 * edits to `bundle.mjs`.
 */
function discoverWorkerEntryPoints(modulesRoot) {
  const workers = {};
  const skippedDirs = new Set(['tests', 'dto', 'node_modules']);

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skippedDirs.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
        continue;
      }

      if (entry.isFile() && entry.name.endsWith('-worker.module.ts')) {
        const entryName = path.basename(entry.name, '.ts');
        const fullPath = path.join(dir, entry.name);
        if (workers[entryName]) {
          throw new Error(
            `Duplicate lazy worker entry name "${entryName}" found at ${fullPath} and ${workers[entryName]}`,
          );
        }
        workers[entryName] = fullPath;
      }
    }
  };

  walk(modulesRoot);
  return workers;
}

/**
 * Entry points built directly from TypeScript source with code splitting so
 * shared modules keep a single runtime identity while lazy workers & Swagger
 * stay in separate deferred chunks without running a slow `tsc` emit pass.
 */
const ENTRY_POINTS = {
  main: path.join(srcDir, 'main.ts'),
  'swagger.config': path.join(srcDir, 'config/swagger.config.ts'),
  ...discoverWorkerEntryPoints(path.join(srcDir, 'modules')),
};

/**
 * Runtime packages left external so Node resolves native engines, worker threads,
 * static web assets, optional NestJS peers, and explicitly lazy-required GCP SDKs
 * directly from `node_modules` without bloating startup code.
 */
const EXTERNAL_PACKAGES = [
  '@prisma/client',
  '.prisma/client',
  '@prisma/adapter-pg',
  'pg',
  'pg-native',
  'pino',
  'pino-pretty',
  'thread-stream',
  'swagger-ui-express',
  'redoc-express',
  '@nestjs/microservices',
  '@nestjs/microservices/*',
  '@nestjs/websockets',
  '@nestjs/websockets/*',
  '@nestjs/sequelize',
  '@nestjs/sequelize/*',
  '@nestjs/mongoose',
  '@mikro-orm/core',
  '@nestjs/typeorm',
  '@nestjs/typeorm/*',
  'class-transformer/storage',
  'cache-manager',
  '@google-cloud/kms',
  '@google-cloud/secret-manager',
  '@google-cloud/bigquery',
  '@google-cloud/storage',
  'archiver',
  'archiver-zip-encrypted',
];

const ESM_CJS_SHIM_BANNER = [
  "import { createRequire as __createRequire } from 'node:module';",
  "import __path from 'node:path';",
  "import { fileURLToPath as __fileURLToPath } from 'node:url';",
  'const require = __createRequire(import.meta.url);',
  'const __filename = __fileURLToPath(import.meta.url);',
  'const __dirname = __path.dirname(__filename);',
].join('\n');

/**
 * Transpiles workspace TypeScript files with SWC so `emitDecoratorMetadata`
 * (`design:paramtypes`) works natively without running `nest build` / `tsc`.
 * Uses CommonJS module interop semantics (`ignoreDynamic: true`) so Nest/Pino/Joi
 * imports match `tsc` while preserving native `import(...)` code-splitting.
 */
const swcDecoratorPlugin = {
  name: 'swc-typescript-decorators',
  setup(buildContext) {
    buildContext.onLoad({ filter: /\.ts$/ }, async (args) => {
      if (!args.path.startsWith(srcDir)) {
        return undefined;
      }

      const source = await fs.promises.readFile(args.path, 'utf8');
      const result = await swc.transform(source, {
        filename: args.path,
        jsc: {
          parser: {
            syntax: 'typescript',
            decorators: true,
          },
          transform: {
            legacyDecorator: true,
            decoratorMetadata: true,
          },
          target: 'es2023',
          keepClassNames: true,
        },
        module: {
          type: 'commonjs',
          ignoreDynamic: true,
        },
        sourceMaps: false,
      });

      return {
        contents: result.code,
        loader: 'js',
      };
    });
  },
};

function copyNotificationTemplates() {
  const templatesSrc = path.join(srcDir, 'modules/notifications/templates');
  const templatesDest = path.join(distDir, 'modules/notifications/templates');
  fs.rmSync(templatesDest, { recursive: true, force: true });
  fs.cpSync(templatesSrc, templatesDest, { recursive: true, force: true });
}

async function run() {
  const startedAt = performance.now();

  fs.rmSync(outDir, { recursive: true, force: true });
  copyNotificationTemplates();

  await build({
    entryPoints: ENTRY_POINTS,
    outdir: outDir,
    tsconfig: path.join(projectRoot, 'tsconfig.json'),
    bundle: true,
    splitting: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    chunkNames: 'chunks/[name]-[hash]',
    keepNames: true,
    minifyWhitespace: true,
    minifySyntax: true,
    sourcemap: false,
    logLevel: 'warning',
    external: EXTERNAL_PACKAGES,
    plugins: [swcDecoratorPlugin],
    define: {
      'process.env.JEST_WORKER_ID': 'undefined',
    },
    banner: {
      js: ESM_CJS_SHIM_BANNER,
    },
  });

  const elapsedMs = (performance.now() - startedAt).toFixed(1);
  console.log(`Built & bundled dist/bundle/*.mjs in ${elapsedMs} ms`);
}

run().catch((err) => {
  console.error('Bundle build failed:', err);
  process.exit(1);
});
