import { randomUUID } from 'crypto';

import {
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  VersioningType,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { seconds, ThrottlerModule } from '@nestjs/throttler';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { ClsModule, ClsService } from 'nestjs-cls';

import { ClientIdentityGuard } from '@common/guards/client-identity.guard';
import { TimezoneResponseInterceptor } from '@common/interceptors';
import { configureMiddleware, MiddlewareModule } from '@common/middlewares';
import { GlobalExceptionFilter } from '@core/exception-filters/global-exception.filter';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { GcpSecretManagerModule } from '@core/gcp-secret-manager/gcp-secret-manager.module';
import { GcpSecretManagerService } from '@core/gcp-secret-manager/gcp-secret-manager.service';
import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerModule, LoggerService } from '@core/logger';
import { AppValidationPipe } from '@core/pipes';
import { PrismaExceptionFilter } from '@infrastructure/database/exception-filters/prisma-exception.filter';
import { PrismaModule } from '@infrastructure/database/prisma.module';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { HttpClientModule, HttpClientService } from '@infrastructure/http';
import { RedisModule } from '@infrastructure/redis';
import { AdminSecurityModule } from '@modules/admin/security/admin-security.module';
import { AdminTotpService } from '@modules/admin/security/admin-totp.service';
import {
  generateBase32Secret,
  generateTotpCode,
  TOTP_PERIOD_SECONDS,
} from '@modules/admin/security/utils/totp.utils';
import { AuthModule } from '@modules/auth/auth.module';
import { AuthMethod } from '@modules/auth/utils/auth-method.utils';
import { FirebaseModule } from '@modules/firebase/firebase.module';
import { FirebaseService } from '@modules/firebase/firebase.service';
import type { FirebaseValidationResult } from '@modules/firebase/firebase.service';
import { PubSubPublisherService } from '@modules/pubsub/pubsub-publisher.service';
import { PubSubModule } from '@modules/pubsub/pubsub.module';

class InMemoryRedisClient {
  private store = new Map<string, { val: unknown; expiresAt?: number }>();

  private getValidItem(key: string) {
    const item = this.store.get(key);
    if (!item) return undefined;
    if (item.expiresAt && Date.now() > item.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return item;
  }

  async set(
    key: string,
    value: string,
    mode?: string,
    duration?: number,
    flag?: string,
  ): Promise<'OK' | null> {
    if (flag === 'NX' || mode === 'NX') {
      if (this.getValidItem(key) !== undefined) {
        return null;
      }
    }
    let expiresAt: number | undefined;
    if (mode === 'EX' && typeof duration === 'number') {
      expiresAt = Date.now() + duration * 1000;
    }
    this.store.set(key, { val: String(value), expiresAt });
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    const item = this.getValidItem(key);
    if (!item) return null;
    return typeof item.val === 'string' ? item.val : null;
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map((k) => this.get(k)));
  }

  async getdel(key: string): Promise<string | null> {
    const val = await this.get(key);
    this.store.delete(key);
    return val;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.store.delete(key)) deleted++;
    }
    return deleted;
  }

  async incr(key: string): Promise<number> {
    const item = this.getValidItem(key);
    const current = item ? Number(item.val) + 1 : 1;
    this.store.set(key, {
      val: String(current),
      expiresAt: item?.expiresAt,
    });
    return current;
  }

  async ttl(key: string): Promise<number> {
    const item = this.getValidItem(key);
    if (!item) return -2;
    if (!item.expiresAt) return -1;
    const rem = Math.ceil((item.expiresAt - Date.now()) / 1000);
    return rem > 0 ? rem : -2;
  }

  async smembers(key: string): Promise<string[]> {
    const item = this.getValidItem(key);
    if (!item || !(item.val instanceof Set)) return [];
    return Array.from(item.val as Set<string>);
  }

  async sismember(key: string, member: string): Promise<number> {
    const item = this.getValidItem(key);
    if (!item) return 0;
    if (item.val instanceof Set) {
      return item.val.has(member) ? 1 : 0;
    }
    return 0;
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    let item = this.store.get(key);
    if (!item || !(item.val instanceof Set)) {
      item = { val: new Set<string>() };
      this.store.set(key, item);
    }
    let added = 0;
    for (const m of members) {
      if ((item.val as Set<string>).has(m)) continue;
      (item.val as Set<string>).add(m);
      added++;
    }
    return added;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const item = this.store.get(key);
    if (!item || !(item.val instanceof Set)) return 0;
    let removed = 0;
    for (const m of members) {
      if ((item.val as Set<string>).delete(m)) removed++;
    }
    return removed;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const item = this.store.get(key);
    if (!item) return 0;
    item.expiresAt = Date.now() + seconds * 1000;
    return 1;
  }

  pipeline(): {
    sadd: (key: string, ...members: string[]) => unknown;
    expire: (key: string, seconds: number) => unknown;
    exec: () => Promise<[Error | null, unknown][]>;
  } {
    const commands: (() => Promise<unknown>)[] = [];
    const chain = {
      sadd: (key: string, ...members: string[]) => {
        commands.push(() => this.sadd(key, ...members));
        return chain;
      },
      expire: (key: string, seconds: number) => {
        commands.push(() => this.expire(key, seconds));
        return chain;
      },
      exec: async () => {
        const results: [Error | null, unknown][] = [];
        for (const cmd of commands) {
          try {
            const res = await cmd();
            results.push([null, res]);
          } catch (err) {
            results.push([err as Error, null]);
          }
        }
        return results;
      },
    };
    return chain;
  }

  async ping(): Promise<'PONG'> {
    return 'PONG';
  }

  async eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown> {
    const keys = args.slice(0, numKeys).map(String);
    const argv = args.slice(numKeys);

    // Email OTP verify script
    if (script.includes('EXPIRED_OR_MISSING') && numKeys === 1) {
      const otpKey = keys[0];
      const inputHash = String(argv[0] ?? '');
      const raw = await this.get(otpKey);
      if (!raw) {
        return [0, 'EXPIRED_OR_MISSING'];
      }
      const parsed = JSON.parse(raw) as {
        otpHash?: string;
        attempts?: number;
        maxAttempts?: number;
      };
      let attempts = Number(parsed.attempts ?? 0);
      const maxAttempts = Number(parsed.maxAttempts ?? 5);

      if (attempts >= maxAttempts) {
        await this.del(otpKey);
        return [0, 'MAX_ATTEMPTS', String(attempts)];
      }

      const storedHash = String(parsed.otpHash ?? '');
      if (storedHash.length > 0 && storedHash === inputHash) {
        await this.del(otpKey);
        return [1, 'OK'];
      }

      attempts += 1;
      const remainingAttempts = maxAttempts - attempts;
      if (remainingAttempts <= 0) {
        await this.del(otpKey);
        return [0, 'MAX_ATTEMPTS', String(attempts)];
      }

      const remainingTtl = await this.ttl(otpKey);
      if (remainingTtl <= 0) {
        await this.del(otpKey);
        return [0, 'EXPIRED_OR_MISSING'];
      }

      parsed.attempts = attempts;
      await this.set(otpKey, JSON.stringify(parsed), 'EX', remainingTtl);
      return [0, 'MISMATCH', String(attempts), String(remainingAttempts)];
    }

    // Email OTP rate-limit + store script
    if (script.includes('USER_COOLDOWN') && numKeys === 5) {
      const [
        userCooldownKey,
        emailCooldownKey,
        userHourlyKey,
        emailHourlyKey,
        otpKey,
      ] = keys;
      const cooldownTtl = Number(argv[0]);
      const hourlyLimit = Number(argv[1]);
      const hourlyWindow = Number(argv[2]);
      const otpPayload = String(argv[3]);
      const otpTtl = Number(argv[4]);

      if ((await this.get(userCooldownKey)) !== null) {
        return [0, 'USER_COOLDOWN'];
      }
      if ((await this.get(emailCooldownKey)) !== null) {
        return [0, 'EMAIL_COOLDOWN'];
      }
      const userHourly = Number((await this.get(userHourlyKey)) ?? '0');
      if (userHourly >= hourlyLimit) {
        return [0, 'USER_HOURLY_LIMIT', String(userHourly)];
      }
      const emailHourly = Number((await this.get(emailHourlyKey)) ?? '0');
      if (emailHourly >= hourlyLimit) {
        return [0, 'EMAIL_HOURLY_LIMIT', String(emailHourly)];
      }

      await this.set(userCooldownKey, '1', 'EX', cooldownTtl);
      await this.set(emailCooldownKey, '1', 'EX', cooldownTtl);

      const newUserHourly = await this.incr(userHourlyKey);
      if (newUserHourly === 1 || (await this.ttl(userHourlyKey)) === -1) {
        await this.expire(userHourlyKey, hourlyWindow);
      }

      const newEmailHourly = await this.incr(emailHourlyKey);
      if (newEmailHourly === 1 || (await this.ttl(emailHourlyKey)) === -1) {
        await this.expire(emailHourlyKey, hourlyWindow);
      }

      await this.set(otpKey, otpPayload, 'EX', otpTtl);
      return [1, 'OK'];
    }

    if (script.includes("redis.call('INCR', KEYS[1])")) {
      const key = keys[0];
      const ttlSeconds = Number(argv[0]);
      const item = this.store.get(key);
      let current = 1;
      if (item && (!item.expiresAt || item.expiresAt > Date.now())) {
        current = Number(item.val) + 1;
        item.val = String(current);
        if (!item.expiresAt && ttlSeconds) {
          item.expiresAt = Date.now() + ttlSeconds * 1000;
        }
      } else {
        this.store.set(key, {
          val: String(current),
          expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined,
        });
      }
      return current;
    }

    if (numKeys === 2) {
      const hitsKey = keys[0];
      const blockKey = keys[1];
      const ttl = Number(argv[0]);
      const limit = Number(argv[1]);
      const blockDuration = Number(argv[2]);

      const now = Date.now();
      const blockItem = this.store.get(blockKey);
      if (blockItem && blockItem.expiresAt && blockItem.expiresAt > now) {
        return [limit + 1, 0, 1, Math.ceil((blockItem.expiresAt - now) / 1000)];
      }

      let hits = 1;
      const hitItem = this.store.get(hitsKey);
      let timeToExpire = ttl;
      if (hitItem && hitItem.expiresAt && hitItem.expiresAt > now) {
        hits = Number(hitItem.val) + 1;
        hitItem.val = String(hits);
        timeToExpire = Math.ceil((hitItem.expiresAt - now) / 1000);
      } else {
        this.store.set(hitsKey, {
          val: String(hits),
          expiresAt: now + ttl * 1000,
        });
      }

      let isBlocked = 0;
      let timeToBlockExpire = 0;
      if (hits > limit) {
        isBlocked = 1;
        timeToBlockExpire = blockDuration;
        this.store.set(blockKey, {
          val: '1',
          expiresAt: now + blockDuration * 1000,
        });
      }

      return [hits, timeToExpire, isBlocked, timeToBlockExpire];
    }

    return 1;
  }

  async quit(): Promise<'OK'> {
    return 'OK';
  }

  disconnect(): void {}
}

@Module({
  imports: [MiddlewareModule],
})
class MiddlewareConfigTestModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    configureMiddleware(consumer);
  }
}

export interface AuthTestAppOptions {
  /**
   * When true, mounts `MiddlewareModule` and applies `configureMiddleware()`
   * so `RequestIdMiddleware` and `TimezoneMiddleware` run as in production.
   */
  enableMiddleware?: boolean;
}

export interface AppTestContext {
  app: INestApplication;
  prisma: PrismaService;
  mockFirebaseValidation: jest.Mock<Promise<FirebaseValidationResult>>;
  mockHttpClient: {
    get: jest.Mock;
    post: jest.Mock;
    put: jest.Mock;
    patch: jest.Mock;
    delete: jest.Mock;
    isAxiosError: jest.Mock;
  };
}

/**
 * Builds a fully-bootstrapped NestJS test application scoped to the AuthModule.
 *
 * Firebase is replaced with a controllable mock so tests are not coupled to
 * real Firebase tokens. All other dependencies (Prisma, KMS, JWT) run against
 * the real .env.test configuration.
 */
export async function createAuthTestApp(
  extraModules: any[] = [],
  options?: AuthTestAppOptions,
): Promise<AppTestContext> {
  // Ensure required test environment variables are populated
  process.env.GCP_OIDC_AUDIENCE =
    process.env.GCP_OIDC_AUDIENCE ||
    'https://backend-service-54c574542a-el.a.run.app';
  process.env.GCP_ADMIN_OIDC_AUDIENCE =
    process.env.GCP_ADMIN_OIDC_AUDIENCE ||
    'https://admin-portal-test.breathaway.app';
  process.env.JWT_AUDIENCE =
    process.env.JWT_AUDIENCE || 'breathaway-mobile-app';
  process.env.APP_NAME = process.env.APP_NAME || 'BreathAway';
  process.env.MIN_APP_VERSION = process.env.MIN_APP_VERSION || '1.0.0';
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
  process.env.META_VERIFY_TOKEN =
    process.env.META_VERIFY_TOKEN || 'test_meta_verify_token_123';
  process.env.META_APP_SECRET =
    process.env.META_APP_SECRET || 'test_meta_app_secret_value_123';
  process.env.SUPABASE_URL =
    process.env.SUPABASE_URL || 'https://mock-chats-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY =
    process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-chats-service-role-key';
  process.env.SUPABASE_JWT_KEY_ID =
    process.env.SUPABASE_JWT_KEY_ID || 'mock-key-id';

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

  // Prevent actual GCP PubSub calls
  jest
    .spyOn(PubSubPublisherService.prototype, 'publish')
    .mockResolvedValue('mock-message-id');

  // Mock Google OIDC token verification for AdminOidcAuthGuard
  jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation(((
    options: any,
  ) => {
    if (options?.idToken === TEST_ADMIN_TOKEN) {
      return Promise.resolve({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          email: TEST_ADMIN_EMAIL,
          email_verified: true,
          sub: '109876543210987654321',
          aud: options?.audience?.[0] || 'mock-audience',
        }),
      } as any);
    }
    if (options?.idToken === 'unauthorized-admin-token') {
      return Promise.resolve({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          email: 'unauthorized-admin@example.com',
          email_verified: true,
          sub: '999999999999999999999',
          aud: options?.audience?.[0] || 'mock-audience',
        }),
      } as any);
    }
    return Promise.reject(new Error('Invalid Google ID token'));
  }) as any);

  // Mock Google IAM policy discovery for AdminOidcAuthGuard
  jest
    .spyOn(GoogleAuth.prototype as any, 'getProjectId')
    .mockResolvedValue('test-gcp-project');
  jest.spyOn(GoogleAuth.prototype as any, 'getClient').mockResolvedValue({
    request: jest.fn().mockImplementation((opts: any) => {
      return Promise.resolve({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: [`user:${TEST_ADMIN_EMAIL}`],
            },
          ],
        },
      });
    }),
  } as any);

  const mockFirebaseValidation = jest.fn<
    Promise<FirebaseValidationResult>,
    [string, string]
  >();

  const mockHttpClient = {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    put: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn().mockResolvedValue({ data: {} }),
    isAxiosError: jest.fn((err: unknown) =>
      Boolean(
        err &&
        typeof err === 'object' &&
        ('isAxiosError' in err || 'response' in err),
      ),
    ),
    onModuleDestroy: jest.fn().mockResolvedValue(undefined),
  };

  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        // .env.test (falling back to .env) is loaded by globalSetup before any module boots
        envFilePath: ['.env.test', '.env'],
        cache: false,
      }),
      ThrottlerModule.forRootAsync({
        useFactory: () => [
          { name: 'short', ttl: seconds(1), limit: 100 },
          { name: 'medium', ttl: seconds(10), limit: 200 },
          { name: 'long', ttl: seconds(60), limit: 500 },
        ],
      }),
      LoggerModule,
      PrismaModule,
      HttpClientModule,
      RedisModule,
      GcpSecretManagerModule,
      IdentityCryptoModule,
      AdminSecurityModule,
      FirebaseModule,
      AuthModule,
      PubSubModule,
      ClsModule.forRoot({
        global: true,
        middleware: {
          mount: true,
          setup: (cls, req: any) => {
            cls.set('requestStart', Date.now());
            cls.set('ipAddress', req.ip);
            cls.set('userAgent', req.headers?.['x-user-agent']);

            const requestId = req.headers?.['x-request-id'] || randomUUID();
            cls.set('requestId', requestId);

            const traceContext = req.headers?.['x-cloud-trace-context'];
            if (traceContext) {
              cls.set('traceContext', traceContext);
            }
          },
        },
      }),
      EventEmitterModule.forRoot(),
      ...(options?.enableMiddleware
        ? [MiddlewareModule, MiddlewareConfigTestModule]
        : []),
      ...extraModules,
    ],
    providers: [
      {
        provide: APP_GUARD,
        useClass: ClientIdentityGuard,
      },
      TimezoneResponseInterceptor,
    ],
  })
    .overrideProvider('FIREBASE_ADMIN_APP')
    .useValue({
      name: '[DEFAULT]',
      delete: jest.fn().mockResolvedValue(undefined),
    })
    .overrideProvider(FirebaseService)
    .useValue({
      validateFirebaseToken: mockFirebaseValidation,
      getUserByPhoneNumber: jest.fn().mockResolvedValue(null),
      getUserByEmail: jest.fn().mockResolvedValue(null),
      deleteUser: jest.fn().mockResolvedValue(undefined),
      onModuleInit: jest.fn(),
      getMessaging: jest.fn(),
    })
    .overrideProvider(PubSubPublisherService)
    .useValue({
      publish: jest.fn().mockResolvedValue('mock-message-id'),
      onModuleDestroy: jest.fn().mockResolvedValue(undefined),
    })
    .overrideProvider(GcpSecretManagerService)
    .useValue({
      upsertSecret: jest
        .fn()
        .mockResolvedValue('projects/test/secrets/test/versions/1'),
      getSecret: jest
        .fn()
        .mockRejectedValue(new Error('Secret not found in test')),
      onModuleDestroy: jest.fn().mockResolvedValue(undefined),
    })
    .overrideProvider(HttpClientService)
    .useValue(mockHttpClient)
    .overrideProvider('REDIS_CLIENT')
    .useValue(new InMemoryRedisClient())
    .compile();

  const app = moduleFixture.createNestApplication({ rawBody: true });

  // Mirror main.ts bootstrap
  const logger = app.get(LoggerService);
  app.useLogger(logger);

  // Suppress expected 4xx HTTP exception logs from the global filter during tests
  const originalForContext = logger.forContext.bind(logger);
  jest.spyOn(logger, 'forContext').mockImplementation((context: string) => {
    const contextualLogger = originalForContext(context);
    if (
      context === 'GlobalExceptionFilter' ||
      context === 'PrismaExceptionFilter'
    ) {
      const originalError = contextualLogger.error.bind(contextualLogger);
      contextualLogger.error = (
        message: unknown,
        meta?: Record<string, unknown>,
      ) => {
        if (
          meta &&
          typeof meta.statusCode === 'number' &&
          meta.statusCode >= 400 &&
          meta.statusCode < 500
        ) {
          return;
        }
        originalError(message, meta);
      };
    }
    return contextualLogger;
  });

  app.useGlobalFilters(
    new GlobalExceptionFilter(
      logger,
      app.get(ConfigService),
      app.get(ClsService),
    ),
    new PrismaExceptionFilter(logger, app.get(ClsService)),
  );
  app.useGlobalInterceptors(app.get(TimezoneResponseInterceptor));
  app.useGlobalPipes(new AppValidationPipe());
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
    prefix: 'api/v',
  });

  await app.listen(0, '127.0.0.1');

  const prisma = moduleFixture.get(PrismaService);

  return { app, prisma, mockFirebaseValidation, mockHttpClient };
}

/**
 * Builds a mock FirebaseValidationResult for phone authentication.
 */
export function mockPhoneFirebaseToken(
  phoneNumber: string,
  isVerified = true,
): FirebaseValidationResult {
  return {
    decodedToken: {
      uid: 'test-firebase-uid',
      phone_number: phoneNumber,
      firebase: { sign_in_provider: 'phone' },
    } as never,
    authMethod: {
      method: AuthMethod.PHONE,
      identifier: phoneNumber,
      isVerified,
    },
  };
}

/**
 * Builds a mock FirebaseValidationResult for email/password authentication.
 */
export function mockEmailFirebaseToken(
  email: string,
  isVerified = true,
): FirebaseValidationResult {
  return {
    decodedToken: {
      uid: 'test-firebase-uid',
      email,
      email_verified: isVerified,
      firebase: { sign_in_provider: 'password' },
    } as never,
    authMethod: {
      method: AuthMethod.EMAIL,
      identifier: email,
      isVerified,
    },
  };
}

export const TEST_ADMIN_EMAIL = 'admin@breathaway.com';
export const TEST_ADMIN_SUB = '109876543210987654321';
export const TEST_ADMIN_TOKEN = 'test-admin-token';

/**
 * Generates an Admin Authorization Bearer header for Google OIDC auth.
 */
export function buildAdminAuthHeader(token: string = TEST_ADMIN_TOKEN): string {
  return `Bearer ${token}`;
}

/**
 * Ensures the test admin user exists and has TOTP enrolled, returning the plaintext Base32 secret.
 */
export async function enrollTestAdminTotp(
  app: INestApplication,
  options?: { email?: string; sub?: string },
): Promise<string> {
  const prisma = app.get(PrismaService);
  const identityCrypto = app.get(IdentityCryptoService);
  const email = (options?.email ?? TEST_ADMIN_EMAIL).trim().toLowerCase();
  const sub = options?.sub ?? TEST_ADMIN_SUB;

  const secret = generateBase32Secret(20);
  const encryptedSecret = await identityCrypto.encryptText(
    secret,
    CRYPTO_AAD.ADMIN_TOTP_SECRET,
  );

  await prisma.adminUser.upsert({
    where: { email },
    update: {
      adminSub: sub,
      isActive: true,
      totpEnabled: true,
      totpSecretEncrypted: encryptedSecret,
      totpEnrolledAt: new Date(),
      totpLastUsedTimeStep: null,
      totpFailedAttempts: 0,
      totpLockedUntil: null,
    },
    create: {
      email,
      adminSub: sub,
      isActive: true,
      totpEnabled: true,
      totpSecretEncrypted: encryptedSecret,
      totpEnrolledAt: new Date(),
    },
  });

  return secret;
}

/**
 * Resets replay state for the test admin and returns a fresh 6-digit TOTP code.
 */
export async function generateFreshAdminTotpCode(
  prisma: PrismaService,
  secret: string,
  email: string = TEST_ADMIN_EMAIL,
): Promise<string> {
  await prisma.adminUser.updateMany({
    where: { email: email.trim().toLowerCase() },
    data: {
      totpLastUsedTimeStep: null,
      totpFailedAttempts: 0,
      totpLockedUntil: null,
    },
  });

  const currentStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
  return generateTotpCode(secret, currentStep);
}

/**
 * Creates a valid Tier 2 step-up session token for the enrolled test admin.
 */
export async function createTestAdminStepUpToken(
  app: INestApplication,
  secret: string,
  options?: { email?: string; sub?: string },
): Promise<string> {
  const prisma = app.get(PrismaService);
  const adminTotpService = app.get(AdminTotpService);
  const email = (options?.email ?? TEST_ADMIN_EMAIL).trim().toLowerCase();
  const sub = options?.sub ?? TEST_ADMIN_SUB;

  const code = await generateFreshAdminTotpCode(prisma, secret, email);
  const session = await adminTotpService.createStepUpSession(
    { email, sub },
    code,
  );
  return session.stepUpToken;
}

/**
 * Generates a valid Basic Auth header value from username:password.
 * @deprecated Use buildAdminAuthHeader for admin endpoints.
 */
export function buildBasicAuthHeader(
  username: string,
  password: string,
): string {
  const encoded = Buffer.from(`${username}:${password}`).toString('base64');
  return `Basic ${encoded}`;
}

/**
 * Reads the dev login credentials from env vars set by .env.test.
 * @deprecated /api/v1/admin/dev-login now uses AdminOidcAuthGuard (buildAdminAuthHeader).
 */
export function getDevLoginCredentials(configService: ConfigService): {
  username: string;
  password: string;
} {
  return {
    username: configService.getOrThrow<string>('DEV_LOGIN_USERNAME'),
    password: configService.getOrThrow<string>('DEV_LOGIN_PASSWORD'),
  };
}
