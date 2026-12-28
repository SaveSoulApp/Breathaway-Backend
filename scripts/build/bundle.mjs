import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const distDir = path.join(projectRoot, 'dist');
const outDir = path.join(distDir, 'bundle');

/**
 * Entry points built with code splitting so shared modules/classes
 * keep a single runtime identity while lazy workers & Swagger stay in
 * separate deferred chunks.
 */
const ENTRY_POINTS = {
  main: path.join(distDir, 'main.js'),
  'swagger.config': path.join(distDir, 'config/swagger.config.js'),
  'dsar-export-worker.module': path.join(
    distDir,
    'modules/users/dsar-export-worker.module.js',
  ),
  'reports-worker.module': path.join(
    distDir,
    'modules/reports/reports-worker.module.js',
  ),
  'maintenance-worker.module': path.join(
    distDir,
    'modules/maintenance/maintenance-worker.module.js',
  ),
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

async function run() {
  const startedAt = performance.now();

  fs.rmSync(outDir, { recursive: true, force: true });

  await build({
    entryPoints: ENTRY_POINTS,
    outdir: outDir,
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
    define: {
      'process.env.JEST_WORKER_ID': 'undefined',
    },
    banner: {
      js: ESM_CJS_SHIM_BANNER,
    },
  });

  const elapsedMs = (performance.now() - startedAt).toFixed(1);
  console.log(`Bundled dist/bundle/*.mjs in ${elapsedMs} ms`);
}

run().catch((err) => {
  console.error('Bundle build failed:', err);
  process.exit(1);
});
