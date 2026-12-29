/**
 * Grace window in milliseconds during which a refresh token that was just rotated
 * can be presented again (e.g. concurrent requests on mobile cold starts, serverless SSR proxies,
 * bfcache restores, or network retries) and receive the exact same rotated token pair rather than
 * triggering family-wide session revocation.
 */
export const ROTATION_GRACE_PERIOD_MS = 10 * 1000; // 10 seconds

/**
 * TTL in seconds for caching the rotated auth response in Redis (Upstash).
 * Slightly exceeds ROTATION_GRACE_PERIOD_MS to ensure cache availability throughout the grace window.
 */
export const ROTATION_GRACE_TTL_SECONDS = 15; // 15 seconds

/**
 * Key prefix for caching rotated token responses in Redis / memory.
 */
export const AUTH_REFRESH_GRACE_PREFIX = 'auth:refresh:grace:';

/**
 * Delay in milliseconds between retry attempts when polling for an in-flight
 * concurrent rotation response after a Compare-and-Swap (CAS) update collision.
 */
export const CONCURRENT_ROTATION_WAIT_MS = 50;

/**
 * Maximum retry attempts to poll Redis / local cache for an in-flight rotation response
 * before concluding the operation failed.
 */
export const CONCURRENT_ROTATION_MAX_RETRIES = 5;

/**
 * Key prefix for caching positive active user JWT status in Redis.
 * Key shape: user:active:<userId> (Redis Set of active token JTIs)
 */
export const AUTH_USER_ACTIVE_PREFIX = 'user:active:';

/**
 * Default TTL in seconds for user active status cache in Redis (5 minutes).
 */
export const DEFAULT_JWT_CACHE_TTL_SECONDS = 300;

/**
 * Key prefix for tracking explicitly revoked access token JTIs in Redis.
 * Key shape: auth:revoked:<jti>
 */
export const AUTH_REVOKED_TOKEN_PREFIX = 'auth:revoked:';

/**
 * Key prefix for tracking explicitly revoked session family IDs in Redis.
 * Key shape: auth:revoked:family:<familyId>
 */
export const AUTH_REVOKED_FAMILY_PREFIX = 'auth:revoked:family:';

/**
 * Key prefix for tracking user-wide revocation cutoff timestamps (epoch seconds).
 * Key shape: auth:revoked:before:<userId>
 */
export const AUTH_REVOKED_BEFORE_PREFIX = 'auth:revoked:before:';

/**
 * TTL in seconds for keeping revoked access token JTIs blacklisted in Redis (60 minutes).
 * Covers the natural lifespan of standard access tokens.
 */
export const REVOKED_TOKEN_TTL_SECONDS = 60 * 60; // 3600 seconds
