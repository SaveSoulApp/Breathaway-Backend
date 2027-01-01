import Joi from 'joi';

/**
 * Validation options for Joi environment schema.
 * - allowUnknown: true ensures environment variables not explicitly defined in the schema
 *   (e.g., dynamic credentials, system runtime variables) are preserved and not rejected.
 * - abortEarly: false collects and reports all validation errors at startup rather than stopping at the first failure.
 */
export const envValidationOptions: Joi.ValidationOptions = {
  allowUnknown: true,
  abortEarly: false,
};

/**
 * Applies `prodSchema` whenever either `NODE_ENV` or `DEPLOYMENT_ENV` is `'production'`,
 * matching runtime `isProductionEnvironment()` semantics.
 */
function whenProduction(
  prodSchema: Joi.Schema,
  nonProdSchema: Joi.Schema,
): Joi.Schema {
  return Joi.when('NODE_ENV', {
    is: 'production',
    then: prodSchema,
    otherwise: Joi.when('DEPLOYMENT_ENV', {
      is: 'production',
      then: prodSchema,
      otherwise: nonProdSchema,
    }),
  });
}

/**
 * Joi schema for validating application environment variables at startup.
 * Enforces strict typing, value coercion, enum checking, and serverless-resilient defaults
 * across core runtime settings, database pools, authentication, and external services.
 *
 * Categorized in alignment with deployment layers:
 * scripts/deploy/common.base.sh, common.dev.sh, common.prod.sh, and common.secrets.sh.
 */
export const envValidationSchema = Joi.object({
  // ============================================================================
  // 1. Core Environment & Server Runtime
  // ============================================================================
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test', 'provision')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DEPLOYMENT_ENV: Joi.string()
    .valid('gcp', 'local', 'development', 'production')
    .default('gcp'),
  APP_NAME: Joi.string().default('BreathAway'),
  APP_URL: Joi.string().uri().default('https://breathaway.app/app'),
  API_URL: Joi.string()
    .uri()
    .default('https://backend-service-iluznymhka-el.a.run.app'),
  APP_VERSION: Joi.string().default('1.0.0'),
  MIN_APP_VERSION: Joi.string().default('1.0.0'),
  REQUIRED_PLATFORMS: Joi.string().default('["ios","android","web","postman"]'),
  CORS_ORIGINS: Joi.string().default(
    '["http://localhost:3000","http://localhost:5173"]',
  ),
  TRUST_PROXY_HOPS: Joi.number().integer().min(0).max(10).default(1),
  SWAGGER_ENABLED: Joi.string().valid('true', 'false').default('false'),

  // ============================================================================
  // 2. Database & Connection Pool Management (Cloud SQL PostgreSQL)
  // ============================================================================
  DATABASE_URL: Joi.string().required(),
  DB_POOL_MAX: Joi.number().integer().min(1).max(50).default(4),
  DB_POOL_MIN: Joi.number().integer().min(0).default(0),
  DB_POOL_ACQUISITION_TIMEOUT_MS: Joi.number().integer().min(100).default(5000),
  DB_POOL_IDLE_TIMEOUT_MS: Joi.number().integer().min(0).default(10000),
  DB_POOL_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(0).default(15000),
  DB_SLOW_QUERY_THRESHOLD_MS: Joi.number().integer().min(1).default(200),
  DB_LOG_ALL_QUERIES: Joi.boolean().default(false),

  // ============================================================================
  // 3. Redis Cache & Distributed Throttling
  // ============================================================================
  REDIS_URL: whenProduction(
    Joi.string()
      .pattern(/^rediss:\/\//i)
      .required()
      .messages({
        'string.pattern.base':
          'REDIS_URL must use rediss:// (TLS) in production',
        'any.required': 'REDIS_URL is required in production',
      }),
    Joi.string().optional(),
  ),
  REDIS_CONNECT_TIMEOUT_MS: Joi.number().integer().positive().default(1500),
  REDIS_COMMAND_TIMEOUT_MS: Joi.number().integer().positive().default(2000),
  REDIS_CIRCUIT_FAILURE_THRESHOLD: Joi.number()
    .integer()
    .min(1)
    .max(20)
    .default(2),
  REDIS_CIRCUIT_COOLDOWN_MS: Joi.number()
    .integer()
    .min(1000)
    .max(120000)
    .default(15000),
  IS_THROTTLING_ENABLED_VIA_REDIS: Joi.boolean().default(true),
  THROTTLING_REDIS_ENABLED: Joi.boolean().optional(),

  // ============================================================================
  // 4. Authentication & Client Security
  // ============================================================================
  API_KEYS: Joi.string().optional(),
  CLIENT_IDS: Joi.string().optional(),
  JWT_SECRET: whenProduction(
    Joi.string().min(32).required(),
    Joi.string().optional(),
  ),
  JWT_EXPIRES_IN: Joi.string()
    .trim()
    .pattern(/^[1-9]\d*[smhdwy]?$/)
    .default('60m')
    .messages({
      'string.pattern.base':
        '"JWT_EXPIRES_IN" must be a positive duration string (e.g. "60m", "1h", "14d", or "3600")',
    }),
  JWT_REFRESH_EXPIRES_IN: Joi.string()
    .trim()
    .pattern(/^[1-9]\d*[smhdwy]?$/)
    .default('14d')
    .messages({
      'string.pattern.base':
        '"JWT_REFRESH_EXPIRES_IN" must be a positive duration string (e.g. "14d", "24h", or "3600")',
    }),
  JWT_AUDIENCE: Joi.string().default('breathaway-mobile-app'),
  JWT_ISSUER: Joi.string().default('https://breathaway.app'),
  JWT_CACHE_ENABLED: Joi.boolean().default(true),
  JWT_CACHE_TTL_SECONDS: Joi.number().integer().positive().default(300),
  OTP_TTL: Joi.number().integer().positive().default(900),
  OTP_RATE_LIMIT_TTL: Joi.number().integer().positive().default(120),
  FIREBASE_PROJECT_ID: Joi.string().default('breathaway-development'),
  FIREBASE_CLIENT_EMAIL: Joi.string().optional(),
  FIREBASE_PRIVATE_KEY: Joi.string().optional(),

  // ============================================================================
  // 5. Cryptography & KMS (Envelope Encryption & HMAC)
  // ============================================================================
  ACTIVE_MASTER_KEY_ID: Joi.string().optional(),
  GCP_SECRET_MASTER_KEYS: Joi.string().optional(),
  HMAC_KEY_BASE64: Joi.string().optional(),
  KMS_ACTIVE_KEY_ID: Joi.string().optional(),
  KMS_KEY_NAMES: Joi.string().optional(),
  USE_GOOGLE_CLOUD_KMS: Joi.boolean().optional(),

  // ============================================================================
  // 6. Chat & Supabase Realtime
  // ============================================================================
  ACTIVE_CHAT_MASTER_KEY_ID: Joi.string().optional(),
  GCP_SECRET_CHAT_MASTER_KEYS: Joi.string().optional(),
  SUPABASE_URL: Joi.string().uri().optional(),
  SUPABASE_SERVICE_ROLE_KEY: Joi.string().optional(),
  SUPABASE_JWT_PRIVATE_KEY: Joi.string().optional(),
  SUPABASE_JWT_KEY_ID: Joi.string().empty('').optional(),

  // ============================================================================
  // 7. Payments & Subscriptions (Gateways & In-App Purchases)
  // ============================================================================
  RAZORPAY_KEY_ID: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  RAZORPAY_KEY_SECRET: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  RAZORPAY_WEBHOOK_SECRET: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  CASHFREE_APP_ID: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  CASHFREE_SECRET_KEY: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  STRIPE_PUBLISHABLE_KEY: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  STRIPE_SECRET_KEY: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  STRIPE_WEBHOOK_SECRET: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  REVENUECAT_WEBHOOK_SECRET: whenProduction(
    Joi.string().required(),
    Joi.string().optional(),
  ),
  DEFAULT_COUNTRY_CODE: Joi.string().length(2).uppercase().default('US'),
  APPLE_BUNDLE_ID: Joi.string().default('com.breathaway.app'),
  APPLE_ROOT_CA_PEM: Joi.string().optional(),
  GOOGLE_PACKAGE_NAME: Joi.string().optional(),

  // ============================================================================
  // 8. Notifications (Email, WhatsApp, WebPush)
  // ============================================================================
  EMAIL_PROVIDERS: Joi.string().default('resend,brevo,mailgun'),
  EMAIL_FROM_ADDRESS: Joi.string().email().default('no-reply@breathaway.app'),
  EMAIL_FROM_NAME: Joi.string().default('BreathAway'),
  BREVO_API_KEY: Joi.string().optional(),
  RESEND_API_KEY: Joi.string().optional(),
  MAILGUN_API_KEY: Joi.string().empty('').optional(),
  MAILGUN_DOMAIN: Joi.string().empty('').optional(),
  MAILGUN_HOST: Joi.string().empty('').optional(),
  SENDGRID_API_KEY: Joi.string().empty('').optional(),
  WHATSAPP_PROVIDER: Joi.string().valid('liteapp', 'meta').default('liteapp'),
  LITEAPP_WHATSAPP_URL: Joi.string().uri().default('https://www.liteapp.store'),
  LITEAPP_WHATSAPP_KEY: Joi.string().optional(),
  WHATSAPP_LIKE_NOTIFICATION_ENABLED: Joi.boolean().default(false),
  WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS: Joi.number()
    .integer()
    .min(1)
    .default(7),
  WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES: Joi.string().default('["+91"]'),
  WHATSAPP_RETRY_ENABLED: Joi.boolean().default(true),
  WHATSAPP_RETRY_DELAYS_HOURS: Joi.string()
    .pattern(/^\d+(\.\d+)?(,\d+(\.\d+)?)*$/)
    .default('1,2,4,8,12'),
  WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES: Joi.number()
    .integer()
    .min(1)
    .max(60)
    .default(5),
  WHATSAPP_STATUS_MAX_AGE_HOURS: Joi.number().integer().min(1).default(24),
  WHATSAPP_RETRY_BATCH_SIZE: Joi.number().integer().min(1).max(200).default(50),
  WHATSAPP_RETRY_CONCURRENCY: Joi.number().integer().min(1).max(10).default(3),
  WEBPUSH_ICON_URL: Joi.string().uri().empty('').optional(),
  WEBPUSH_BADGE_URL: Joi.string().uri().empty('').optional(),
  EMAIL_LOGO_URL: Joi.string().uri().empty('').optional(),
  STATUS_EMAIL_VERIFY_TIMEOUT_MS: Joi.number()
    .integer()
    .min(500)
    .max(30000)
    .optional(),
  UNSUBSCRIBE_TOKEN_SECRET: Joi.string().min(32).empty('').optional(),
  UNSUBSCRIBE_TOKEN_TTL_DAYS: Joi.number()
    .integer()
    .min(30)
    .max(3650)
    .default(90),

  // ============================================================================
  // 9. Observability, Logging & Cloud Pub/Sub
  // ============================================================================
  LOG_LEVEL: Joi.string()
    .valid('fatal', 'error', 'warn', 'info', 'debug', 'trace')
    .default('info'),
  SHOULD_LOG_RESPONSE: Joi.boolean().default(false),
  AUDIT_PUBSUB_TOPIC: Joi.string().default('audit-logs-topic'),
  AUDIT_BIGQUERY_DATASET: Joi.string().default('audit_logs_dataset'),
  AUDIT_BIGQUERY_TABLE: Joi.string().default('events'),
  PUBSUB_NOTIFICATIONS_TOPIC: Joi.string().optional(),

  // ============================================================================
  // 10. GCP Infrastructure & Cloud Run
  // ============================================================================
  GCP_PROJECT_ID: whenProduction(
    Joi.string().required(),
    Joi.string().default('breathaway-development'),
  ),
  GCP_BUCKET_NAME: Joi.string().default('breathaway-documents'),
  GCP_SECRET_CACHE_TTL_MS: Joi.number().integer().min(0).default(60000),
  GCP_OIDC_AUDIENCE: Joi.string().empty('').optional(),
  GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS: Joi.string()
    .empty('')
    .custom((value: string, helpers) => {
      const entries = value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (entries.length === 0) {
        return helpers.error('any.invalid');
      }
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const invalidEntry = entries.find((entry) => !emailRegex.test(entry));
      if (invalidEntry) {
        return helpers.error('any.invalid');
      }
      return value;
    }, 'comma-separated service account email validation')
    .messages({
      'any.invalid':
        '"GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS" must be a comma-separated list of valid service account emails',
    })
    .optional(),
  GCP_ADMIN_OIDC_AUDIENCE: Joi.string().optional(),
  GCP_ADMIN_IAM_ROLES: Joi.string().optional(),

  // ============================================================================
  // 11. Integrations & External Webhooks
  // ============================================================================
  INSTAGRAM_ACCESS_TOKEN: Joi.string().optional(),
  INSTAGRAM_ACCOUNT_ID: Joi.string().allow('').required(),
  INSTAGRAM_GRAPH_API_VERSION: Joi.string().default('v21.0'),
  IPINFO_TOKEN: Joi.string().optional(),
  IPINFO_TIMEOUT_MS: Joi.number().integer().min(100).default(1500),
  META_VERIFY_TOKEN: Joi.string().optional(),
  META_APP_SECRET: Joi.string().optional(),

  // ============================================================================
  // 12. Business Policies, Expirations & Batch Retention
  // ============================================================================
  CREDIT_EXPIRY_DAYS: Joi.number().integer().positive().default(90),
  CREDIT_EXPIRY_BATCH_SIZE: Joi.number().integer().positive().default(500),
  LIKE_EXPIRY_DAYS: Joi.number().integer().positive().default(90),
  USER_SESSION_RETENTION_DAYS: Joi.number().integer().positive().default(30),
  USER_SESSION_CLEANUP_BATCH_SIZE: Joi.number()
    .integer()
    .positive()
    .default(500),
  NOTIFICATION_RETENTION_DAYS: Joi.number().integer().positive().default(90),
  NOTIFICATION_CLEANUP_BATCH_SIZE: Joi.number()
    .integer()
    .positive()
    .default(5000),
  DSAR_EXPORT_BUCKET_NAME: Joi.string().optional(),
  DSAR_EXPORT_RETENTION_DAYS: Joi.number().integer().min(1).max(30).default(7),
  DSAR_SIGNED_URL_TTL_MINUTES: Joi.number()
    .integer()
    .min(5)
    .max(1440)
    .default(60),
  DSAR_EXPORT_COOLDOWN_HOURS: Joi.number().integer().min(1).max(72).default(24),

  // ============================================================================
  // 13. API Documentation & Admin Access
  // ============================================================================
  SWAGGER_USERNAME: Joi.string().optional(),
  SWAGGER_PASSWORD: Joi.string().optional(),
});
