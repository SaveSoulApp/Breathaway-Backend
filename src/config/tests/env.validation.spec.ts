import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { envValidationOptions, envValidationSchema } from '../env.validation';

describe('envValidationSchema', () => {
  const baseValidEnv = {
    DATABASE_URL:
      'postgresql://user:password@localhost:5432/mydb?schema=public',
    INSTAGRAM_ACCOUNT_ID: '17841400000000000',
  };

  describe('valid configurations & defaults', () => {
    it('should pass and apply all default values when only required variables are provided', () => {
      const { error, value } = envValidationSchema.validate(
        baseValidEnv,
        envValidationOptions,
      );

      expect(error).toBeUndefined();

      // Database pool defaults
      expect(value.DB_POOL_MAX).toBe(4);
      expect(value.DB_POOL_MIN).toBe(0);
      expect(value.DB_POOL_ACQUISITION_TIMEOUT_MS).toBe(5000);
      expect(value.DB_POOL_IDLE_TIMEOUT_MS).toBe(10000);
      expect(value.DB_POOL_STATEMENT_TIMEOUT_MS).toBe(15000);
      expect(value.DB_SLOW_QUERY_THRESHOLD_MS).toBe(200);
      expect(value.DB_LOG_ALL_QUERIES).toBe(false);

      // Core environment defaults
      expect(value.NODE_ENV).toBe('development');
      expect(value.PORT).toBe(3000);
      expect(value.DEPLOYMENT_ENV).toBe('gcp');
      expect(value.APP_NAME).toBe('BreathAway');
      expect(value.APP_URL).toBe('https://breathaway.app/app');
      expect(value.API_URL).toBe(
        'https://backend-service-iluznymhka-el.a.run.app',
      );
      expect(value.UNSUBSCRIBE_TOKEN_TTL_DAYS).toBe(90);
      expect(value.WEBPUSH_ICON_URL).toBeUndefined();
      expect(value.WEBPUSH_BADGE_URL).toBeUndefined();
      expect(value.EMAIL_LOGO_URL).toBeUndefined();
      expect(value.MIN_APP_VERSION).toBe('1.0.0');
      expect(value.REQUIRED_PLATFORMS).toBe(
        '["ios","android","web","postman"]',
      );
      expect(value.CORS_ORIGINS).toBe(
        '["http://localhost:3000","http://localhost:5173"]',
      );

      // Observability defaults
      expect(value.LOG_LEVEL).toBe('info');

      // GCP & Infrastructure defaults
      expect(value.GCP_PROJECT_ID).toBe('breathaway-development');
      expect(value.GCP_BUCKET_NAME).toBe('breathaway-documents');
      expect(value.FIREBASE_PROJECT_ID).toBe('breathaway-development');
      expect(value.AUDIT_PUBSUB_TOPIC).toBe('audit-logs-topic');

      // Auth & Security defaults
      expect(value.JWT_EXPIRES_IN).toBe('60m');
      expect(value.JWT_REFRESH_EXPIRES_IN).toBe('14d');
      expect(value.JWT_AUDIENCE).toBe('breathaway-mobile-app');
      expect(value.JWT_ISSUER).toBe('https://breathaway.app');
      expect(value.JWT_CACHE_ENABLED).toBe(true);
      expect(value.JWT_CACHE_TTL_SECONDS).toBe(300);
      expect(value.REDIS_CONNECT_TIMEOUT_MS).toBe(1500);
      expect(value.REDIS_COMMAND_TIMEOUT_MS).toBe(2000);
      expect(value.REDIS_CIRCUIT_FAILURE_THRESHOLD).toBe(2);
      expect(value.REDIS_CIRCUIT_COOLDOWN_MS).toBe(15000);
      expect(value.IS_THROTTLING_ENABLED_VIA_REDIS).toBe(true);
      expect(value.OTP_TTL).toBe(900);
      expect(value.OTP_RATE_LIMIT_TTL).toBe(120);

      // Domain expiration defaults
      expect(value.CREDIT_EXPIRY_DAYS).toBe(90);
      expect(value.LIKE_EXPIRY_DAYS).toBe(90);

      // Subscriptions & Regional Pricing Defaults
      expect(value.DEFAULT_COUNTRY_CODE).toBe('US');
      expect(value.IPINFO_TIMEOUT_MS).toBe(1500);

      // Email defaults
      expect(value.EMAIL_PROVIDERS).toBe('resend,brevo,mailgun');
      expect(value.EMAIL_FROM_ADDRESS).toBe('no-reply@breathaway.app');
      expect(value.EMAIL_FROM_NAME).toBe('BreathAway');

      // WhatsApp defaults
      expect(value.WHATSAPP_PROVIDER).toBe('liteapp');
      expect(value.LITEAPP_WHATSAPP_URL).toBe('https://www.liteapp.store');
      expect(value.WHATSAPP_LIKE_NOTIFICATION_ENABLED).toBe(false);
      expect(value.WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS).toBe(7);
      expect(value.WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES).toBe('["+91"]');
      expect(value.WHATSAPP_RETRY_ENABLED).toBe(true);
      expect(value.WHATSAPP_RETRY_DELAYS_HOURS).toBe('1,2,4,8,12');
      expect(value.WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES).toBe(5);
      expect(value.WHATSAPP_STATUS_MAX_AGE_HOURS).toBe(24);
      expect(value.WHATSAPP_RETRY_BATCH_SIZE).toBe(50);
      expect(value.WHATSAPP_RETRY_CONCURRENCY).toBe(3);

      // Swagger & proxy defaults
      expect(value.SWAGGER_ENABLED).toBe('false');
      expect(value.TRUST_PROXY_HOPS).toBe(1);

      // Batch & Retention defaults
      expect(value.CREDIT_EXPIRY_BATCH_SIZE).toBe(500);
      expect(value.USER_SESSION_RETENTION_DAYS).toBe(30);
      expect(value.USER_SESSION_CLEANUP_BATCH_SIZE).toBe(500);
      expect(value.NOTIFICATION_RETENTION_DAYS).toBe(90);
      expect(value.NOTIFICATION_CLEANUP_BATCH_SIZE).toBe(5000);

      // Integration & Runtime defaults
      expect(value.APP_VERSION).toBe('1.0.0');
      expect(value.SHOULD_LOG_RESPONSE).toBe(false);
      expect(value.INSTAGRAM_GRAPH_API_VERSION).toBe('v21.0');
    });

    it('should coerce string values into numbers for all numeric fields', () => {
      const customEnv = {
        ...baseValidEnv,
        DB_POOL_MAX: '8',
        DB_POOL_MIN: '2',
        DB_POOL_ACQUISITION_TIMEOUT_MS: '3000',
        DB_POOL_IDLE_TIMEOUT_MS: '6000',
        DB_POOL_STATEMENT_TIMEOUT_MS: '12000',
        DB_SLOW_QUERY_THRESHOLD_MS: '150',
        DB_LOG_ALL_QUERIES: 'true',
        PORT: '8080',
        OTP_TTL: '600',
        OTP_RATE_LIMIT_TTL: '180',
        CREDIT_EXPIRY_DAYS: '180',
        LIKE_EXPIRY_DAYS: '60',
        NOTIFICATION_RETENTION_DAYS: '45',
        NOTIFICATION_CLEANUP_BATCH_SIZE: '1000',
      };

      const { error, value } = envValidationSchema.validate(
        customEnv,
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.DB_POOL_MAX).toBe(8);
      expect(value.DB_POOL_MIN).toBe(2);
      expect(value.DB_POOL_ACQUISITION_TIMEOUT_MS).toBe(3000);
      expect(value.DB_POOL_IDLE_TIMEOUT_MS).toBe(6000);
      expect(value.DB_POOL_STATEMENT_TIMEOUT_MS).toBe(12000);
      expect(value.DB_SLOW_QUERY_THRESHOLD_MS).toBe(150);
      expect(value.DB_LOG_ALL_QUERIES).toBe(true);
      expect(value.PORT).toBe(8080);
      expect(value.OTP_TTL).toBe(600);
      expect(value.OTP_RATE_LIMIT_TTL).toBe(180);
      expect(value.CREDIT_EXPIRY_DAYS).toBe(180);
      expect(value.LIKE_EXPIRY_DAYS).toBe(60);
      expect(value.NOTIFICATION_RETENTION_DAYS).toBe(45);
      expect(value.NOTIFICATION_CLEANUP_BATCH_SIZE).toBe(1000);
    });

    it('should preserve unknown environment variables when allowUnknown is true', () => {
      const envWithExtras = {
        ...baseValidEnv,
        SECRET_KEY_FROM_GCP: 'sensitive-secret',
        CUSTOM_HEADER: 'header-val',
      };

      const { error, value } = envValidationSchema.validate(
        envWithExtras,
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.SECRET_KEY_FROM_GCP).toBe('sensitive-secret');
      expect(value.CUSTOM_HEADER).toBe('header-val');
    });
  });

  describe('invalid configurations', () => {
    it('should fail when DATABASE_URL is missing', () => {
      const { error } = envValidationSchema.validate({}, envValidationOptions);

      expect(error).toBeDefined();
      expect(error?.message).toContain('"DATABASE_URL" is required');
    });

    it('should fail when INSTAGRAM_ACCOUNT_ID is missing', () => {
      const { error } = envValidationSchema.validate(
        { DATABASE_URL: baseValidEnv.DATABASE_URL },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"INSTAGRAM_ACCOUNT_ID" is required');
    });

    it('should allow empty string for INSTAGRAM_ACCOUNT_ID', () => {
      const { error, value } = envValidationSchema.validate(
        { ...baseValidEnv, INSTAGRAM_ACCOUNT_ID: '' },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.INSTAGRAM_ACCOUNT_ID).toBe('');
    });

    it('should fail when DB_POOL_MAX is not a number', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, DB_POOL_MAX: 'invalid_max' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"DB_POOL_MAX" must be a number');
    });

    it('should fail when DB_POOL_MAX is less than 1', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, DB_POOL_MAX: '0' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"DB_POOL_MAX" must be greater than or equal to 1',
      );
    });

    it('should fail when LOG_LEVEL is invalid', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, LOG_LEVEL: 'verbose_invalid' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"LOG_LEVEL" must be one of');
    });

    it('should fail when WHATSAPP_PROVIDER is unsupported', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, WHATSAPP_PROVIDER: 'unsupported' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"WHATSAPP_PROVIDER" must be one of');
    });

    it('should fail when LITEAPP_WHATSAPP_URL is not a valid URI', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, LITEAPP_WHATSAPP_URL: 'invalid-uri' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"LITEAPP_WHATSAPP_URL" must be a valid uri',
      );
    });

    it('should fail when WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS is less than 1', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS: 0 },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS" must be greater than or equal to 1',
      );
    });

    it('should coerce and accept custom WhatsApp like notification settings', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          WHATSAPP_LIKE_NOTIFICATION_ENABLED: 'true',
          WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS: '14',
          WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES: '["+91","+65"]',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.WHATSAPP_LIKE_NOTIFICATION_ENABLED).toBe(true);
      expect(value.WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS).toBe(14);
      expect(value.WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES).toBe('["+91","+65"]');
    });

    it('should validate and accept custom WhatsApp delivery retry settings', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          WHATSAPP_RETRY_ENABLED: 'false',
          WHATSAPP_RETRY_DELAYS_HOURS: '24,48',
          WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES: '10',
          WHATSAPP_STATUS_MAX_AGE_HOURS: '48',
          WHATSAPP_RETRY_BATCH_SIZE: '100',
          WHATSAPP_RETRY_CONCURRENCY: '5',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.WHATSAPP_RETRY_ENABLED).toBe(false);
      expect(value.WHATSAPP_RETRY_DELAYS_HOURS).toBe('24,48');
      expect(value.WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES).toBe(10);
      expect(value.WHATSAPP_STATUS_MAX_AGE_HOURS).toBe(48);
      expect(value.WHATSAPP_RETRY_BATCH_SIZE).toBe(100);
      expect(value.WHATSAPP_RETRY_CONCURRENCY).toBe(5);
    });

    it('should fail when WHATSAPP_RETRY_DELAYS_HOURS has invalid format', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, WHATSAPP_RETRY_DELAYS_HOURS: '1,invalid,4' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"WHATSAPP_RETRY_DELAYS_HOURS"');
    });

    it('should accept custom EMAIL_PROVIDERS and optional RESEND_API_KEY', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          EMAIL_PROVIDERS: 'resend,brevo',
          RESEND_API_KEY: 're_test_12345',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.EMAIL_PROVIDERS).toBe('resend,brevo');
      expect(value.RESEND_API_KEY).toBe('re_test_12345');
    });

    it('should fail when EMAIL_FROM_ADDRESS is not a valid email', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, EMAIL_FROM_ADDRESS: 'invalid-email-string' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"EMAIL_FROM_ADDRESS" must be a valid email',
      );
    });

    it('should fail when OTP_TTL is not a positive number', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, OTP_TTL: '-10' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"OTP_TTL" must be a positive number');
    });

    it('should accept valid JWT duration strings and reject invalid JWT_EXPIRES_IN or JWT_REFRESH_EXPIRES_IN formats', () => {
      for (const duration of ['60m', '1h', '3600s', '3600', '14d', '1w']) {
        const { error, value } = envValidationSchema.validate(
          {
            ...baseValidEnv,
            JWT_EXPIRES_IN: duration,
            JWT_REFRESH_EXPIRES_IN: duration,
          },
          envValidationOptions,
        );
        expect(error).toBeUndefined();
        expect(value.JWT_EXPIRES_IN).toBe(duration);
        expect(value.JWT_REFRESH_EXPIRES_IN).toBe(duration);
      }

      for (const invalid of ['15min', '0m', '-5m', 'abc']) {
        const { error } = envValidationSchema.validate(
          { ...baseValidEnv, JWT_EXPIRES_IN: invalid },
          envValidationOptions,
        );
        expect(error).toBeDefined();
        expect(error?.message).toContain('"JWT_EXPIRES_IN"');
      }

      const { error: refreshError } = envValidationSchema.validate(
        { ...baseValidEnv, JWT_REFRESH_EXPIRES_IN: '0d' },
        envValidationOptions,
      );
      expect(refreshError).toBeDefined();
      expect(refreshError?.message).toContain('"JWT_REFRESH_EXPIRES_IN"');
    });

    it('should fail when CREDIT_EXPIRY_DAYS is not positive', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, CREDIT_EXPIRY_DAYS: '0' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"CREDIT_EXPIRY_DAYS" must be a positive number',
      );
    });

    it('should fail when SWAGGER_ENABLED is neither true nor false', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, SWAGGER_ENABLED: 'yes' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"SWAGGER_ENABLED" must be one of');
    });

    it('should fail when DEFAULT_COUNTRY_CODE length is not 2 characters', () => {
      const { error } = envValidationSchema.validate(
        { ...baseValidEnv, DEFAULT_COUNTRY_CODE: 'IND' },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"DEFAULT_COUNTRY_CODE" length must be 2 characters long',
      );
    });

    it('should uppercase DEFAULT_COUNTRY_CODE when provided in lowercase', () => {
      const { error, value } = envValidationSchema.validate(
        { ...baseValidEnv, DEFAULT_COUNTRY_CODE: 'us' },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.DEFAULT_COUNTRY_CODE).toBe('US');
    });

    it('should accumulate multiple validation errors when abortEarly is false', () => {
      const { error } = envValidationSchema.validate(
        {
          DB_POOL_MAX: 'invalid',
          LOG_LEVEL: 'invalid',
          WHATSAPP_PROVIDER: 'unknown',
        },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.details.length).toBeGreaterThanOrEqual(4); // DATABASE_URL + 3 invalid fields
    });

    it('should validate custom asset and branding URLs when provided', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          WEBPUSH_ICON_URL: 'https://cdn.example.com/custom-icon.png',
          WEBPUSH_BADGE_URL: 'https://cdn.example.com/custom-badge.png',
          EMAIL_LOGO_URL: 'https://cdn.example.com/custom-logo.png',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.WEBPUSH_ICON_URL).toBe(
        'https://cdn.example.com/custom-icon.png',
      );
      expect(value.WEBPUSH_BADGE_URL).toBe(
        'https://cdn.example.com/custom-badge.png',
      );
      expect(value.EMAIL_LOGO_URL).toBe(
        'https://cdn.example.com/custom-logo.png',
      );
    });

    it('should treat empty string optional deploy variables as undefined', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          MAILGUN_API_KEY: '',
          MAILGUN_DOMAIN: '',
          MAILGUN_HOST: '',
          SENDGRID_API_KEY: '',
          SUPABASE_JWT_KEY_ID: '',
          GCP_OIDC_AUDIENCE: '',
          GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS: '',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.MAILGUN_API_KEY).toBeUndefined();
      expect(value.MAILGUN_DOMAIN).toBeUndefined();
      expect(value.MAILGUN_HOST).toBeUndefined();
      expect(value.SENDGRID_API_KEY).toBeUndefined();
      expect(value.SUPABASE_JWT_KEY_ID).toBeUndefined();
      expect(value.GCP_OIDC_AUDIENCE).toBeUndefined();
      expect(value.GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS).toBeUndefined();
    });

    it('should validate and accept Cashfree payment gateway credentials when provided', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          CASHFREE_APP_ID: 'cf_app_test_12345',
          CASHFREE_SECRET_KEY: 'cf_sec_test_67890',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.CASHFREE_APP_ID).toBe('cf_app_test_12345');
      expect(value.CASHFREE_SECRET_KEY).toBe('cf_sec_test_67890');
    });

    it('should validate and accept Stripe payment gateway credentials when provided', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          STRIPE_PUBLISHABLE_KEY: 'pk_test_12345',
          STRIPE_SECRET_KEY: 'sk_test_67890',
          STRIPE_WEBHOOK_SECRET: 'whsec_test_abcde',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.STRIPE_PUBLISHABLE_KEY).toBe('pk_test_12345');
      expect(value.STRIPE_SECRET_KEY).toBe('sk_test_67890');
      expect(value.STRIPE_WEBHOOK_SECRET).toBe('whsec_test_abcde');
    });

    it('should validate and accept Supabase credentials when provided', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          SUPABASE_URL: 'https://test-project.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-12345',
          SUPABASE_JWT_PRIVATE_KEY: 'test-private-key-pem',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.SUPABASE_URL).toBe('https://test-project.supabase.co');
      expect(value.SUPABASE_SERVICE_ROLE_KEY).toBe(
        'test-service-role-key-12345',
      );
      expect(value.SUPABASE_JWT_PRIVATE_KEY).toBe('test-private-key-pem');
    });

    it('should fail when SUPABASE_URL is not a valid URI', () => {
      const { error } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          SUPABASE_URL: 'not-a-valid-uri',
        },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain('"SUPABASE_URL" must be a valid uri');
    });

    it('should fail when NODE_ENV is production and payment credentials or JWT_SECRET are missing', () => {
      const { error } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          NODE_ENV: 'production',
        },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      const messages = error?.details.map((d) => d.message).join('; ') ?? '';
      expect(messages).toContain('"GCP_PROJECT_ID" is required');
      expect(messages).toContain('REDIS_URL is required in production');
      expect(messages).toContain('"JWT_SECRET" is required');
      expect(messages).toContain('"RAZORPAY_KEY_ID" is required');
      expect(messages).toContain('"RAZORPAY_KEY_SECRET" is required');
      expect(messages).toContain('"RAZORPAY_WEBHOOK_SECRET" is required');
      expect(messages).toContain('"CASHFREE_APP_ID" is required');
      expect(messages).toContain('"CASHFREE_SECRET_KEY" is required');
      expect(messages).toContain('"STRIPE_PUBLISHABLE_KEY" is required');
      expect(messages).toContain('"STRIPE_SECRET_KEY" is required');
      expect(messages).toContain('"STRIPE_WEBHOOK_SECRET" is required');
      expect(messages).toContain('"REVENUECAT_WEBHOOK_SECRET" is required');
    });

    it('should pass when NODE_ENV is production and all required production credentials are provided', () => {
      const { error, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          NODE_ENV: 'production',
          GCP_PROJECT_ID: 'breathaway-prod',
          REDIS_URL: 'rediss://redis.internal:6379',
          JWT_SECRET: 'prod-jwt-secret-key-1234567890ab',
          RAZORPAY_KEY_ID: 'rzp_live_test_123',
          RAZORPAY_KEY_SECRET: 'rzp_live_secret_456',
          RAZORPAY_WEBHOOK_SECRET: 'rzp_whsec_789',
          CASHFREE_APP_ID: 'cf_app_live_123',
          CASHFREE_SECRET_KEY: 'cf_sec_live_456',
          STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
          STRIPE_SECRET_KEY: 'sk_live_456',
          STRIPE_WEBHOOK_SECRET: 'whsec_live_789',
          REVENUECAT_WEBHOOK_SECRET: 'rc_whsec_live_789',
        },
        envValidationOptions,
      );

      expect(error).toBeUndefined();
      expect(value.NODE_ENV).toBe('production');
      expect(value.GCP_PROJECT_ID).toBe('breathaway-prod');
      expect(value.JWT_SECRET).toBe('prod-jwt-secret-key-1234567890ab');
      expect(value.RAZORPAY_KEY_ID).toBe('rzp_live_test_123');
      expect(value.CASHFREE_APP_ID).toBe('cf_app_live_123');
      expect(value.STRIPE_PUBLISHABLE_KEY).toBe('pk_live_123');
      expect(value.REVENUECAT_WEBHOOK_SECRET).toBe('rc_whsec_live_789');
    });

    it('should fail when NODE_ENV is production and JWT_SECRET is shorter than 32 characters', () => {
      const { error } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          NODE_ENV: 'production',
          GCP_PROJECT_ID: 'breathaway-prod',
          JWT_SECRET: 'short-secret',
          RAZORPAY_KEY_ID: 'rzp_live_test_123',
          RAZORPAY_KEY_SECRET: 'rzp_live_secret_456',
          RAZORPAY_WEBHOOK_SECRET: 'rzp_whsec_789',
          CASHFREE_APP_ID: 'cf_app_live_123',
          CASHFREE_SECRET_KEY: 'cf_sec_live_456',
          STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
          STRIPE_SECRET_KEY: 'sk_live_456',
          STRIPE_WEBHOOK_SECRET: 'whsec_live_789',
          REVENUECAT_WEBHOOK_SECRET: 'rc_whsec_live_789',
        },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      expect(error?.message).toContain(
        '"JWT_SECRET" length must be at least 32 characters long',
      );
    });

    it('should validate GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS as comma-separated emails when provided', () => {
      const { error: validError, value } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS:
            'pubsub-invoker@proj.iam.gserviceaccount.com, scheduler-invoker@proj.iam.gserviceaccount.com',
        },
        envValidationOptions,
      );
      expect(validError).toBeUndefined();
      expect(value.GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS).toContain(
        'pubsub-invoker@proj.iam.gserviceaccount.com',
      );

      const { error: invalidError } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS: 'invalid-service-account',
        },
        envValidationOptions,
      );
      expect(invalidError).toBeDefined();
      expect(invalidError?.message).toContain(
        'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS',
      );
    });

    it('should require rediss:// REDIS_URL and GCP_PROJECT_ID when NODE_ENV is production', () => {
      const prodCreds = {
        ...baseValidEnv,
        NODE_ENV: 'production',
        JWT_SECRET: 'prod-jwt-secret-key-1234567890ab',
        RAZORPAY_KEY_ID: 'rzp_live_test_123',
        RAZORPAY_KEY_SECRET: 'rzp_live_secret_456',
        RAZORPAY_WEBHOOK_SECRET: 'rzp_whsec_789',
        CASHFREE_APP_ID: 'cf_app_live_123',
        CASHFREE_SECRET_KEY: 'cf_sec_live_456',
        STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
        STRIPE_SECRET_KEY: 'sk_live_456',
        STRIPE_WEBHOOK_SECRET: 'whsec_live_789',
        REVENUECAT_WEBHOOK_SECRET: 'rc_whsec_live_789',
      };

      const { error: insecureRedisError } = envValidationSchema.validate(
        {
          ...prodCreds,
          REDIS_URL: 'redis://redis.internal:6379',
          GCP_PROJECT_ID: 'breathaway-prod',
        },
        envValidationOptions,
      );

      expect(insecureRedisError).toBeDefined();
      expect(insecureRedisError?.message).toContain(
        'REDIS_URL must use rediss:// (TLS) in production',
      );

      const { error: missingProjectError } = envValidationSchema.validate(
        {
          ...prodCreds,
          REDIS_URL: 'rediss://redis.internal:6379',
        },
        envValidationOptions,
      );

      expect(missingProjectError).toBeDefined();
      expect(missingProjectError?.message).toContain(
        '"GCP_PROJECT_ID" is required',
      );

      const { error: missingRedisError } = envValidationSchema.validate(
        {
          ...prodCreds,
          GCP_PROJECT_ID: 'breathaway-prod',
        },
        envValidationOptions,
      );

      expect(missingRedisError).toBeDefined();
      expect(missingRedisError?.message).toContain(
        'REDIS_URL is required in production',
      );

      const { error: validProdError } = envValidationSchema.validate(
        {
          ...prodCreds,
          REDIS_URL: 'rediss://redis.internal:6379',
          GCP_PROJECT_ID: 'breathaway-prod',
        },
        envValidationOptions,
      );

      expect(validProdError).toBeUndefined();
    });

    it('should enforce production requirements when DEPLOYMENT_ENV is production even if NODE_ENV is not', () => {
      const { error } = envValidationSchema.validate(
        {
          ...baseValidEnv,
          NODE_ENV: 'development',
          DEPLOYMENT_ENV: 'production',
          REDIS_URL: 'redis://redis.internal:6379',
        },
        envValidationOptions,
      );

      expect(error).toBeDefined();
      const messages = error?.details.map((d) => d.message).join('; ') ?? '';
      expect(messages).toContain(
        'REDIS_URL must use rediss:// (TLS) in production',
      );
      expect(messages).toContain('"JWT_SECRET" is required');
      expect(messages).toContain('"GCP_PROJECT_ID" is required');
      expect(messages).toContain('"RAZORPAY_KEY_ID" is required');

      const { error: missingRedisInDeploymentProdError } =
        envValidationSchema.validate(
          {
            ...baseValidEnv,
            NODE_ENV: 'development',
            DEPLOYMENT_ENV: 'production',
          },
          envValidationOptions,
        );
      expect(
        missingRedisInDeploymentProdError?.details
          .map((d) => d.message)
          .join('; '),
      ).toContain('REDIS_URL is required in production');
    });
  });

  describe('NestJS ConfigModule integration', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      process.env = { ...originalEnv };
    });

    afterAll(() => {
      process.env = originalEnv;
    });

    it('should inject validated and coerced numbers into ConfigService via ConfigModule', async () => {
      process.env.DATABASE_URL =
        'postgresql://user:password@localhost:5432/mydb?schema=public';
      process.env.INSTAGRAM_ACCOUNT_ID = '17841400000000000';
      process.env.DB_POOL_MAX = '6';
      process.env.OTP_TTL = '450';
      process.env.CREDIT_EXPIRY_DAYS = '120';
      process.env.EMAIL_PROVIDERS = 'resend,brevo';
      process.env.RESEND_API_KEY = 're_integrated_key';
      process.env.CASHFREE_APP_ID = 'cf_app_integrated_123';
      process.env.CASHFREE_SECRET_KEY = 'cf_sec_integrated_456';
      process.env.SUPABASE_URL = 'https://supabase-integrated.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'supabase-sec-integrated-789';

      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            ignoreEnvFile: true,
            validationSchema: envValidationSchema,
            validationOptions: envValidationOptions,
          }),
        ],
      }).compile();

      const configService = moduleRef.get(ConfigService);
      expect(configService.get<number>('DB_POOL_MAX')).toBe(6);
      expect(configService.get<number>('OTP_TTL')).toBe(450);
      expect(configService.get<number>('CREDIT_EXPIRY_DAYS')).toBe(120);
      expect(configService.get<string>('EMAIL_PROVIDERS')).toBe('resend,brevo');
      expect(configService.get<string>('RESEND_API_KEY')).toBe(
        're_integrated_key',
      );
      expect(configService.get<string>('CASHFREE_APP_ID')).toBe(
        'cf_app_integrated_123',
      );
      expect(configService.get<string>('CASHFREE_SECRET_KEY')).toBe(
        'cf_sec_integrated_456',
      );
      expect(configService.get<string>('SUPABASE_URL')).toBe(
        'https://supabase-integrated.supabase.co',
      );
      expect(configService.get<string>('SUPABASE_SERVICE_ROLE_KEY')).toBe(
        'supabase-sec-integrated-789',
      );
    });

    it('should throw during bootstrap if an invalid environment value is passed in process.env', async () => {
      process.env.DATABASE_URL =
        'postgresql://user:password@localhost:5432/mydb?schema=public';
      process.env.INSTAGRAM_ACCOUNT_ID = '17841400000000000';
      process.env.LOG_LEVEL = 'unsupported_log_level';

      await expect(
        Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({
              ignoreEnvFile: true,
              validationSchema: envValidationSchema,
              validationOptions: envValidationOptions,
            }),
          ],
        }).compile(),
      ).rejects.toThrow();
    });
  });
});
