import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';

/**
 * Minimal .env file parser — only handles KEY=VALUE and KEY="VALUE" lines.
 * Avoids a runtime `dotenv` dependency that may not be installed.
 */
function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const raw = trimmed.slice(eqIdx + 1).trim();
    const value = raw.replace(/^["']|["']$/g, '');
    if (key && !(key in process.env)) {
      process.env[key] = value;
    }
  }
}

export default async function globalSetup(): Promise<void> {
  // Enforce UTC timezone to match main.ts
  process.env.TZ = 'UTC';

  // Load .env.test so DATABASE_URL is available for the Prisma CLI subprocess.
  // We do NOT overwrite vars that are already set (e.g. by CI).
  loadEnvFile(path.resolve(process.cwd(), '.env.test'));

  // Normalize API_KEYS and CLIENT_IDS into platform-keyed JSON format if configured as JSON arrays
  if (process.env.API_KEYS) {
    try {
      const parsed = JSON.parse(process.env.API_KEYS);
      if (Array.isArray(parsed)) {
        process.env.API_KEYS = JSON.stringify({
          ios: [parsed[0] ?? 'test-ios-api-key'],
          android: [parsed[1] ?? 'test-android-api-key'],
          web: [parsed[2] ?? 'test-web-api-key'],
          postman: [parsed[3] ?? 'test-postman-api-key'],
        });
      }
    } catch {
      // Keep existing value if not JSON
    }
  }

  if (process.env.CLIENT_IDS) {
    try {
      const parsed = JSON.parse(process.env.CLIENT_IDS);
      if (Array.isArray(parsed)) {
        process.env.CLIENT_IDS = JSON.stringify({
          ios: [parsed[0] ?? 'test-ios-client-id'],
          android: [parsed[1] ?? 'test-android-client-id'],
          web: [parsed[2] ?? 'test-web-client-id'],
          postman: [parsed[3] ?? 'test-postman-client-id'],
        });
      }
    } catch {
      // Keep existing value if not JSON
    }
  }

  // Ensure default GCP OIDC test credentials are set
  process.env.GCP_OIDC_AUDIENCE =
    process.env.GCP_OIDC_AUDIENCE ||
    'https://backend-service-54c574542a-el.a.run.app';
  process.env.JWT_AUDIENCE =
    process.env.JWT_AUDIENCE || 'breathaway-mobile-app';
  process.env.APP_NAME = process.env.APP_NAME || 'BreathAway';
  process.env.MIN_APP_VERSION = process.env.MIN_APP_VERSION || '1.0.0';

  // Ensure test environment variables for payment gateways and external providers
  process.env.RAZORPAY_KEY_ID =
    process.env.RAZORPAY_KEY_ID || 'rzp_test_mock_key_id';
  process.env.RAZORPAY_KEY_SECRET =
    process.env.RAZORPAY_KEY_SECRET || 'rzp_test_mock_key_secret';
  process.env.RAZORPAY_WEBHOOK_SECRET =
    process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_test_mock_webhook_secret';
  process.env.CASHFREE_APP_ID =
    process.env.CASHFREE_APP_ID || 'cf_test_mock_app_id';
  process.env.CASHFREE_SECRET_KEY =
    process.env.CASHFREE_SECRET_KEY || 'cf_test_mock_secret_key';
  process.env.REVENUECAT_WEBHOOK_SECRET =
    process.env.REVENUECAT_WEBHOOK_SECRET || 'rc_test_mock_webhook_secret';
  process.env.INSTAGRAM_ACCESS_TOKEN =
    process.env.INSTAGRAM_ACCESS_TOKEN || 'test_instagram_token_12345';
  process.env.SUPABASE_URL =
    process.env.SUPABASE_URL || 'https://mock-chats-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY =
    process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-chats-service-role-key';
  process.env.SUPABASE_JWT_KEY_ID =
    process.env.SUPABASE_JWT_KEY_ID || 'mock-key-id';

  // Run pending migrations against the test database.
  // `prisma migrate deploy` is idempotent — safe to call on every run.
  // It also implicitly creates the schema if it does not yet exist.
  try {
    execSync('npx prisma migrate deploy', {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL,
      },
    });
  } catch (error) {
    console.warn(
      '⚠️ [globalSetup] Could not run "prisma migrate deploy". Test database may be offline.',
      error instanceof Error ? error.message : error,
    );
  }
}
