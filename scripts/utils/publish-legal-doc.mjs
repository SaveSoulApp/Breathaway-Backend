import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Storage } from '@google-cloud/storage';

const LEGAL_DOC_METADATA = {
  TERMS_OF_SERVICE: {
    defaultTitle: 'Terms and Conditions',
    pathSlug: 'terms',
    defaultUrl: 'https://breathaway.app/terms',
  },
  PRIVACY_POLICY: {
    defaultTitle: 'Privacy Policy',
    pathSlug: 'privacy',
    defaultUrl: 'https://breathaway.app/privacy',
  },
  CANCELLATION_POLICY: {
    defaultTitle: 'Cancellation and Refund Policy',
    pathSlug: 'cancellation-and-refund',
    defaultUrl: 'https://breathaway.app/cancellation-and-refund',
  },
};

const CONTENT_TYPE_BY_EXT = {
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function printHelp() {
  console.log(`Usage:
  node scripts/utils/publish-legal-doc.mjs --type <TYPE> --version <VERSION> --file <PATH> [options]

Required:
  -t, --type <TYPE>           TERMS_OF_SERVICE | PRIVACY_POLICY | CANCELLATION_POLICY
  -v, --version <VERSION>     Version identifier (e.g. 1.0.0 or 2026-12-26)
  -f, --file <PATH>           Path to the canonical local legal snapshot file (.pdf, .html, .md, .txt)

Options:
  -b, --bucket <BUCKET>       GCS archive bucket (default: $LEGAL_ARCHIVE_BUCKET or "breathaway-legal-archive")
      --object <KEY>          GCS object path inside bucket (default: <slug>/v<version><ext>)
  -u, --url <URL>             Canonical public URL (default: https://breathaway.app/<slug>)
      --title <TITLE>         Display title (default: standard title for the document type)
      --summary <TEXT>        Summary of material changes (changeSummary)
      --effective-at <ISO>    ISO 8601 effective timestamp (omitted defaults to server publish time)
      --expected-hash <HEX>   Verify computed SHA-256 matches an expected 64-char hex digest before uploading/publishing
      --requires-reacceptance Require active users to re-accept this version (default: false)
      --upload                Upload immutable snapshot to GCS (uses ifGenerationMatch: 0 to prevent overwrites)
      --publish               POST payload to <api-url>/api/v1/legal/admin/versions
      --api-url <URL>         Backend base URL for --publish (default: $API_BASE_URL or http://localhost:3000)
      --token <JWT>           Google OIDC ID token for AdminOidcAuthGuard (default: $ADMIN_OIDC_TOKEN)
      --seed-snippet          Also print a prisma/seed.ts object snippet
      --dry-run               Preview computed hash, GCS URI, and HTTP call without uploading or publishing
  -h, --help                  Show this help message
`);
}

function fail(message, secretToRedact) {
  const safeMessage =
    secretToRedact && typeof message === 'string'
      ? message.replaceAll(secretToRedact, '[REDACTED]')
      : message;
  console.error(`Error: ${safeMessage}`);
  process.exit(1);
}

function parseCliArgs() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        type: { type: 'string', short: 't' },
        version: { type: 'string', short: 'v' },
        file: { type: 'string', short: 'f' },
        bucket: { type: 'string', short: 'b' },
        object: { type: 'string' },
        url: { type: 'string', short: 'u' },
        title: { type: 'string' },
        summary: { type: 'string' },
        'effective-at': { type: 'string' },
        'expected-hash': { type: 'string' },
        'requires-reacceptance': { type: 'boolean', default: false },
        upload: { type: 'boolean', default: false },
        publish: { type: 'boolean', default: false },
        'api-url': { type: 'string' },
        token: { type: 'string' },
        'seed-snippet': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const { values } = parsed;
  if (values.help) {
    printHelp();
    process.exit(0);
  }

  if (!values.type || !(values.type in LEGAL_DOC_METADATA)) {
    fail(
      `--type is required and must be one of: ${Object.keys(LEGAL_DOC_METADATA).join(', ')}`,
    );
  }

  const version = values.version?.trim();
  if (!version) {
    fail('--version is required and cannot be empty');
  }

  if (!values.file) {
    fail('--file is required');
  }

  return {
    type: values.type,
    version,
    filePath: path.resolve(values.file),
    bucket:
      values.bucket?.trim() ||
      process.env.LEGAL_ARCHIVE_BUCKET?.trim() ||
      'breathaway-legal-archive',
    objectKey: values.object?.trim(),
    documentUrl:
      values.url?.trim() || LEGAL_DOC_METADATA[values.type].defaultUrl,
    title: values.title?.trim() || LEGAL_DOC_METADATA[values.type].defaultTitle,
    changeSummary: values.summary?.trim(),
    effectiveAt: values['effective-at']?.trim(),
    expectedHash: values['expected-hash']?.trim().toLowerCase(),
    requiresReacceptance: Boolean(values['requires-reacceptance']),
    upload: Boolean(values.upload),
    publish: Boolean(values.publish),
    apiUrl: (
      values['api-url']?.trim() ||
      process.env.API_BASE_URL?.trim() ||
      'http://localhost:3000'
    ).replace(/\/+$/, ''),
    token: values.token?.trim() || process.env.ADMIN_OIDC_TOKEN?.trim(),
    seedSnippet: Boolean(values['seed-snippet']),
    dryRun: Boolean(values['dry-run']),
  };
}

function validateAndReadFile(filePath) {
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    fail(`File not found: ${filePath}`);
  }

  if (!stats.isFile()) {
    fail(`Path is not a regular file: ${filePath}`);
  }

  if (stats.size === 0) {
    fail(`File is empty: ${filePath}`);
  }

  const bytes = fs.readFileSync(filePath);
  const contentHash = createHash('sha256').update(bytes).digest('hex');

  if (!SHA256_HEX_RE.test(contentHash)) {
    fail(`Unexpected SHA-256 digest generated: ${contentHash}`);
  }

  return { bytes, contentHash, sizeBytes: stats.size };
}

function validateOptions(opts) {
  if (/[\\/]|\.\./.test(opts.version)) {
    fail('--version must not contain path separators or ".."');
  }

  if (
    opts.objectKey &&
    (opts.objectKey.includes('\\') || opts.objectKey.split('/').includes('..'))
  ) {
    fail('--object must not contain backslashes or ".." path segments');
  }

  try {
    new URL(opts.documentUrl);
  } catch {
    fail(`Invalid --url value: ${opts.documentUrl}`);
  }

  if (opts.effectiveAt !== undefined) {
    const parsedTime = Date.parse(opts.effectiveAt);
    if (Number.isNaN(parsedTime)) {
      fail(`Invalid --effective-at ISO 8601 timestamp: ${opts.effectiveAt}`);
    }
  }

  if (
    opts.expectedHash !== undefined &&
    !SHA256_HEX_RE.test(opts.expectedHash)
  ) {
    fail(
      '--expected-hash must be a valid 64-character SHA-256 hexadecimal digest',
    );
  }

  if (opts.publish) {
    let parsedApiUrl;
    try {
      parsedApiUrl = new URL(opts.apiUrl);
    } catch {
      fail(`Invalid --api-url value: ${opts.apiUrl}`);
    }

    const isLocalHost =
      parsedApiUrl.hostname === 'localhost' ||
      parsedApiUrl.hostname === '127.0.0.1' ||
      parsedApiUrl.hostname === '[::1]';
    if (!isLocalHost && parsedApiUrl.protocol !== 'https:') {
      fail(
        '--api-url must use https:// when publishing to a non-local host to protect ADMIN_OIDC_TOKEN',
      );
    }

    if (!opts.dryRun && !opts.token) {
      fail(
        '--publish requires a Google OIDC ID token via --token or ADMIN_OIDC_TOKEN',
      );
    }
  }
}

function resolveObjectKey(opts) {
  if (opts.objectKey) {
    return opts.objectKey.replace(/^\/+/, '');
  }

  const ext = path.extname(opts.filePath).toLowerCase();
  const slug = LEGAL_DOC_METADATA[opts.type].pathSlug;
  const versionSegment = opts.version.startsWith('v')
    ? opts.version
    : `v${opts.version}`;
  return `${slug}/${versionSegment}${ext}`;
}

async function uploadSnapshotToGcs({
  bucketName,
  objectKey,
  filePath,
  bytes,
  contentHash,
  type,
  version,
  dryRun,
}) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPE_BY_EXT[ext] || 'application/octet-stream';
  const gcsUri = `gs://${bucketName}/${objectKey}`;

  if (dryRun) {
    console.log(
      `[dry-run] Would upload ${filePath} (${bytes.length} bytes, ${contentType}) -> ${gcsUri} (ifGenerationMatch: 0)`,
    );
    return;
  }

  const storage = new Storage();
  const file = storage.bucket(bucketName).file(objectKey);

  try {
    // ifGenerationMatch: 0 enforces write-once semantics so published snapshots are never overwritten
    await file.save(bytes, {
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: {
        contentType,
        cacheControl: 'no-store',
        metadata: {
          sha256: contentHash,
          documentType: type,
          version,
        },
      },
    });
    console.log(`Uploaded immutable snapshot to ${gcsUri}`);
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? err.code
        : undefined;
    if (code === 412) {
      fail(
        `Snapshot already exists at ${gcsUri}. Legal archive objects are immutable—increment --version instead of overwriting.`,
      );
    }
    fail(
      `Failed to upload snapshot to ${gcsUri}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function publishToBackend({ apiUrl, token, payload, dryRun }) {
  const endpoint = `${apiUrl}/api/v1/legal/admin/versions`;

  if (dryRun) {
    console.log(`[dry-run] Would POST ${endpoint}`);
    return;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-request-id': randomUUID(),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const responseText = await response.text();
  let responseBody;
  try {
    responseBody = JSON.parse(responseText);
  } catch {
    responseBody = responseText;
  }

  if (!response.ok) {
    const safeErrorBody =
      typeof responseBody === 'string'
        ? responseBody
        : JSON.stringify(responseBody, null, 2);
    console.error(
      `Failed to publish legal document version (HTTP ${response.status}):`,
    );
    console.error(
      token ? safeErrorBody.replaceAll(token, '[REDACTED]') : safeErrorBody,
    );
    process.exit(1);
  }

  console.log('\nPublished LegalDocumentVersion successfully:');
  console.log(JSON.stringify(responseBody, null, 2));
}

let activeToken = process.env.ADMIN_OIDC_TOKEN?.trim();

async function main() {
  const opts = parseCliArgs();
  activeToken = opts.token;
  validateOptions(opts);

  const { bytes, contentHash, sizeBytes } = validateAndReadFile(opts.filePath);
  if (opts.expectedHash !== undefined && contentHash !== opts.expectedHash) {
    fail(
      `SHA-256 mismatch for ${opts.filePath}: expected ${opts.expectedHash}, computed ${contentHash}`,
    );
  }
  const objectKey = resolveObjectKey(opts);
  const snapshotStoragePath = opts.upload
    ? `gs://${opts.bucket}/${objectKey}`
    : undefined;

  if (opts.upload) {
    await uploadSnapshotToGcs({
      bucketName: opts.bucket,
      objectKey,
      filePath: opts.filePath,
      bytes,
      contentHash,
      type: opts.type,
      version: opts.version,
      dryRun: opts.dryRun,
    });
  }

  const payload = {
    type: opts.type,
    version: opts.version,
    title: opts.title,
    documentUrl: opts.documentUrl,
    contentHash,
    ...(snapshotStoragePath ? { snapshotStoragePath } : {}),
    requiresReacceptance: opts.requiresReacceptance,
    ...(opts.changeSummary ? { changeSummary: opts.changeSummary } : {}),
    ...(opts.effectiveAt ? { effectiveAt: opts.effectiveAt } : {}),
  };

  console.log('\nComputed Legal Document Metadata:');
  console.log(`  File:          ${opts.filePath} (${sizeBytes} bytes)`);
  console.log(`  SHA-256 Hash:  ${contentHash}`);
  console.log(
    `  Snapshot URI:  ${snapshotStoragePath ?? '(not uploaded; pass --upload to archive to GCS)'}`,
  );

  console.log('\nCreateLegalDocumentVersionRequestDto Payload:');
  console.log(JSON.stringify(payload, null, 2));

  if (opts.seedSnippet) {
    const seedEntry = {
      type: opts.type,
      version: opts.version,
      title: opts.title,
      documentUrl: opts.documentUrl,
      contentHash,
      ...(snapshotStoragePath ? { snapshotStoragePath } : {}),
      requiresReacceptance: opts.requiresReacceptance,
      changeSummary: opts.changeSummary ?? 'Initial launch baseline version.',
      effectiveAt: opts.effectiveAt ?? new Date().toISOString(),
      isActive: true,
    };
    console.log('\nprisma/seed.ts Entry Snippet:');
    console.log(JSON.stringify(seedEntry, null, 2));
  }

  if (
    opts.expectedHash !== undefined &&
    !SHA256_HEX_RE.test(opts.expectedHash)
  ) {
    fail(
      '--expected-hash must be a valid 64-character SHA-256 hexadecimal digest',
    );
  }

  if (opts.publish) {
    await publishToBackend({
      apiUrl: opts.apiUrl,
      token: opts.token,
      payload,
      dryRun: opts.dryRun,
    });
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err), activeToken);
});
