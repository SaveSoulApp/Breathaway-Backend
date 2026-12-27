import { seconds } from '@nestjs/throttler';

/**
 * Strict rate limits for live admin delivery verification endpoints
 * (`POST /api/v1/admin/status/whatsapp/verify` and `POST /api/v1/admin/status/email/verify`).
 *
 * Each call triggers external paid provider APIs and Secret Manager lookups:
 * - short: 1 req / 1s (prevents accidental double-clicks / bursts)
 * - medium: 3 req / 10s (limits rapid verification retries)
 * - long: 5 req / 60s (caps total external test sends per minute)
 */
export const STATUS_VERIFY_THROTTLE = {
  short: { limit: 1, ttl: seconds(1) },
  medium: { limit: 3, ttl: seconds(10) },
  long: { limit: 5, ttl: seconds(60) },
};

/**
 * Moderate rate limits for read-only template discovery endpoints
 * (`GET /api/v1/admin/status/.../templates`).
 *
 * Allows the admin UI to fetch WhatsApp and Email template schemas concurrently
 * on page load while still capping excessive polling:
 * - short: 5 req / 1s
 * - medium: 15 req / 10s
 * - long: 30 req / 60s
 */
export const STATUS_TEMPLATE_DISCOVERY_THROTTLE = {
  short: { limit: 5, ttl: seconds(1) },
  medium: { limit: 15, ttl: seconds(10) },
  long: { limit: 30, ttl: seconds(60) },
};
