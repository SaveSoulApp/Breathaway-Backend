import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { createMockExecutionContext } from '@common/tests/mocks/execution-context.mock';
import { LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';
import { AdminTotpService } from '@modules/admin/security/admin-totp.service';

import { AdminOidcAuthGuard } from '../admin-oidc-auth.guard';

describe('AdminOidcAuthGuard', () => {
  let guard: AdminOidcAuthGuard;
  let clsService: jest.Mocked<ClsService>;
  let configService: jest.Mocked<ConfigService>;

  const mockLoggerService = {
    forContext: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  };

  const defaultUserEmail = 'developer@company.com';
  const defaultUserSub = 'google-sub-12345';

  beforeEach(async () => {
    clsService = {
      set: jest.fn(),
      get: jest.fn(),
    } as unknown as jest.Mocked<ClsService>;

    configService = {
      get: jest.fn((key: string) => {
        if (key === 'GCP_ADMIN_OIDC_AUDIENCE')
          return 'https://api.breathaway.com';
        if (key === 'GCP_PROJECT_ID') return 'test-gcp-project';
        return undefined;
      }),
    } as unknown as jest.Mocked<ConfigService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminOidcAuthGuard,
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: ConfigService, useValue: configService },
        { provide: ClsService, useValue: clsService },
        {
          provide: Reflector,
          useValue: { getAllAndOverride: jest.fn().mockReturnValue(undefined) },
        },
        {
          provide: AdminTotpService,
          useValue: {
            enforceStepUp: jest.fn().mockResolvedValue(undefined),
            ensureActiveIfProvisioned: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    guard = module.get<AdminOidcAuthGuard>(AdminOidcAuthGuard);
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await guard.clearIamCache();
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  describe('Token validation', () => {
    it('should throw UnauthorizedException when Authorization header is missing', async () => {
      const context = createMockExecutionContext({ headers: {} });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException when header does not start with Bearer', async () => {
      const context = createMockExecutionContext({
        headers: { authorization: 'Basic dXNlcjpwYXNz' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException when Bearer token is whitespace', async () => {
      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer   ' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException when Google verifyIdToken throws', async () => {
      jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockRejectedValue(new Error('Token expired'));

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer expired.token.jwt' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException when token issuer is invalid', async () => {
      jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () =>
            ({
              iss: 'https://evil-issuer.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
            }) as any,
        } as any);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid.looking.token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException when email is unverified', async () => {
      jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () =>
            ({
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: false,
              sub: defaultUserSub,
            }) as any,
        } as any);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer unverified.email.token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should accept only GCP_ADMIN_OIDC_AUDIENCE and reject GCP_OIDC_AUDIENCE or gcloud CLI client ID', async () => {
      // Arrange
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_ADMIN_OIDC_AUDIENCE') {
          return 'web-client-id.apps.googleusercontent.com, https://api.breathaway.com';
        }
        if (key === 'GCP_OIDC_AUDIENCE') {
          return 'https://maint.breathaway.com';
        }
        if (key === 'GCP_PROJECT_ID') return 'test-gcp-project';
        return undefined;
      });

      const verifySpy = jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () =>
            ({
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
              aud: 'web-client-id.apps.googleusercontent.com',
            }) as any,
        } as any);

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: jest.fn().mockResolvedValue({
          data: {
            bindings: [
              { role: 'roles/owner', members: [`user:${defaultUserEmail}`] },
            ],
          },
        }),
      } as any);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/api/v1/admin/status/email/templates',
        method: 'GET',
      });

      // Act
      const result = await guard.canActivate(context);

      // Assert
      expect(result).toBe(true);
      expect(verifySpy).toHaveBeenCalledWith({
        idToken: 'valid.google.token',
        audience: [
          'web-client-id.apps.googleusercontent.com',
          'https://api.breathaway.com',
        ],
      });
    });

    it('should ignore REPLACE_WITH_* placeholders and exclude end-user OAuth client IDs', async () => {
      // Arrange
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_ADMIN_OIDC_AUDIENCE') {
          return 'REPLACE_WITH_PROD_WEB_OAUTH_CLIENT_ID.apps.googleusercontent.com, user-app-client.apps.googleusercontent.com, admin-portal.apps.googleusercontent.com';
        }
        if (key === 'GOOGLE_CLIENT_ID') {
          return 'user-app-client.apps.googleusercontent.com';
        }
        if (key === 'GCP_PROJECT_ID') return 'test-gcp-project';
        return undefined;
      });

      const verifySpy = jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () =>
            ({
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
              aud: 'admin-portal.apps.googleusercontent.com',
            }) as any,
        } as any);

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: jest.fn().mockResolvedValue({
          data: {
            bindings: [
              { role: 'roles/owner', members: [`user:${defaultUserEmail}`] },
            ],
          },
        }),
      } as any);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/api/v1/admin/status/email/templates',
        method: 'GET',
      });

      // Act
      const result = await guard.canActivate(context);

      // Assert
      expect(result).toBe(true);
      expect(verifySpy).toHaveBeenCalledWith({
        idToken: 'valid.google.token',
        audience: ['admin-portal.apps.googleusercontent.com'],
      });
    });
  });

  describe('Authorization checks', () => {
    beforeEach(() => {
      jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () =>
            ({
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
              aud: 'https://api.breathaway.com',
            }) as any,
        } as any);
    });

    it('should authorize successfully via GCP Cloud Resource Manager IAM policy', async () => {
      const mockRequest = jest.fn().mockResolvedValue({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: [`user:${defaultUserEmail}`],
            },
          ],
        },
      });

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: mockRequest,
      } as any);

      const req: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/credits/grant',
        method: 'POST',
      };
      const context = createMockExecutionContext(req);

      const result = await guard.canActivate(context);

      expect(result).toBe(true);
      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(clsService.set).toHaveBeenCalledWith(
        'adminEmail',
        defaultUserEmail,
      );
    });

    it('should use cached IAM emails and not call GCP API again within TTL', async () => {
      const mockRequest = jest.fn().mockResolvedValue({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: [`user:${defaultUserEmail}`],
            },
          ],
        },
      });

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: mockRequest,
      } as any);

      const req: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/reports',
        method: 'GET',
      };
      const context = createMockExecutionContext(req);

      // First call
      await guard.canActivate(context);
      expect(mockRequest).toHaveBeenCalledTimes(1);

      // Second call within TTL
      await guard.canActivate(context);
      expect(mockRequest).toHaveBeenCalledTimes(1); // Still 1, verified cache was hit!
    });

    it('should throw ForbiddenException when user is not present in IAM policy', async () => {
      const mockRequest = jest.fn().mockResolvedValue({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: ['user:someone.else@company.com'],
            },
          ],
        },
      });

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: mockRequest,
      } as any);

      const req: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/users/123',
        method: 'DELETE',
      };
      const context = createMockExecutionContext(req);

      await expect(guard.canActivate(context)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ForbiddenException when GCP IAM policy fetch fails with an error', async () => {
      jest
        .spyOn(guard['googleAuth'], 'getClient')
        .mockRejectedValue(new Error('Permission denied'));

      const req: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/users/123',
        method: 'DELETE',
      };
      const context = createMockExecutionContext(req);

      await expect(guard.canActivate(context)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should reject serviceAccount members and roles/editor even if present in IAM policy', async () => {
      const saEmail = 'service-runner@test-gcp-project.iam.gserviceaccount.com';

      jest
        .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
        .mockResolvedValue({
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            email: saEmail,
            email_verified: true,
            sub: 'sa-sub-999',
            aud: 'https://api.breathaway.com',
          }),
        });

      const mockRequest = jest.fn().mockResolvedValue({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: [`serviceAccount:${saEmail}`],
            },
            {
              role: 'roles/editor',
              members: [`user:${saEmail}`],
            },
          ],
        },
      });

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: mockRequest,
      } as any);

      const req: any = {
        headers: { authorization: 'Bearer valid.sa.token' },
        originalUrl: '/v1/admin/transactions',
        method: 'GET',
      };
      const context = createMockExecutionContext(req);

      await expect(guard.canActivate(context)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should deduplicate concurrent in-flight IAM policy fetches (singleflight)', async () => {
      let resolveFetch!: (val: any) => void;
      const fetchPromise = new Promise((res) => {
        resolveFetch = res;
      });

      const mockRequest = jest.fn().mockImplementation(() => fetchPromise);

      jest.spyOn(guard['googleAuth'], 'getClient').mockResolvedValue({
        request: mockRequest,
      } as any);

      const req1: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/users',
        method: 'GET',
      };
      const req2: any = {
        headers: { authorization: 'Bearer valid.google.token' },
        originalUrl: '/v1/admin/reports',
        method: 'GET',
      };

      const ctx1 = createMockExecutionContext(req1);
      const ctx2 = createMockExecutionContext(req2);

      // Launch both concurrently
      const call1 = guard.canActivate(ctx1);
      const call2 = guard.canActivate(ctx2);

      // Resolve the single mock request
      resolveFetch({
        data: {
          bindings: [
            {
              role: 'roles/owner',
              members: [`user:${defaultUserEmail}`],
            },
          ],
        },
      });

      const [res1, res2] = await Promise.all([call1, call2]);

      expect(res1).toBe(true);
      expect(res2).toBe(true);
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    describe('Distributed Redis IAM caching', () => {
      let redisGuard: AdminOidcAuthGuard;
      let mockRedisService: {
        isConfigured: boolean;
        get: jest.Mock;
        set: jest.Mock;
        del: jest.Mock;
      };

      beforeEach(async () => {
        mockRedisService = {
          isConfigured: true,
          get: jest.fn(),
          set: jest.fn(),
          del: jest.fn(),
        };

        const module: TestingModule = await Test.createTestingModule({
          providers: [
            AdminOidcAuthGuard,
            { provide: LoggerService, useValue: mockLoggerService },
            { provide: ConfigService, useValue: configService },
            { provide: ClsService, useValue: clsService },
            {
              provide: Reflector,
              useValue: {
                getAllAndOverride: jest.fn().mockReturnValue(undefined),
              },
            },
            {
              provide: AdminTotpService,
              useValue: {
                enforceStepUp: jest.fn().mockResolvedValue(undefined),
                ensureActiveIfProvisioned: jest
                  .fn()
                  .mockResolvedValue(undefined),
              },
            },
            { provide: RedisService, useValue: mockRedisService },
          ],
        }).compile();

        redisGuard = module.get<AdminOidcAuthGuard>(AdminOidcAuthGuard);

        jest
          .spyOn(redisGuard['oAuth2Client'] as any, 'verifyIdToken')
          .mockResolvedValue({
            getPayload: () => ({
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
              aud: 'https://api.breathaway.com',
            }),
          });
      });

      afterEach(async () => {
        await redisGuard.clearIamCache();
      });

      it('should authorize successfully when admin email is present in Redis cache without calling GCP API', async () => {
        mockRedisService.get.mockResolvedValue(
          JSON.stringify([defaultUserEmail]),
        );

        const mockGcpClient = jest.fn();
        jest
          .spyOn(redisGuard['googleAuth'], 'getClient')
          .mockImplementation(mockGcpClient);

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/v1/admin/dashboard',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        const result = await redisGuard.canActivate(context);

        expect(result).toBe(true);
        expect(mockRedisService.get).toHaveBeenCalledWith(
          'admin:iam:authorized_emails:test-gcp-project',
        );
        expect(mockGcpClient).not.toHaveBeenCalled();
      });

      it('should fetch from GCP IAM policy on Redis cache miss and populate Redis with jittered TTL', async () => {
        mockRedisService.get.mockResolvedValue(null);
        mockRedisService.set.mockResolvedValue('OK');

        const mockRequest = jest.fn().mockResolvedValue({
          data: {
            bindings: [
              {
                role: 'roles/owner',
                members: [`user:${defaultUserEmail}`],
              },
            ],
          },
        });

        jest.spyOn(redisGuard['googleAuth'], 'getClient').mockResolvedValue({
          request: mockRequest,
        } as any);

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/v1/admin/users',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        const result = await redisGuard.canActivate(context);

        expect(result).toBe(true);
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRedisService.set).toHaveBeenCalledWith(
          'admin:iam:authorized_emails:test-gcp-project',
          JSON.stringify([defaultUserEmail]),
          expect.objectContaining({
            ttlSeconds: expect.any(Number),
          }),
        );

        // Verify jitter range is between 270 and 330 seconds
        const ttlOption = mockRedisService.set.mock.calls[0][2];
        expect(ttlOption.ttlSeconds).toBeGreaterThanOrEqual(270);
        expect(ttlOption.ttlSeconds).toBeLessThanOrEqual(330);
      });

      it('should fall back to in-memory cache when Redis GET throws an error', async () => {
        // Pre-populate in-memory fallback
        redisGuard['cachedIamAdminEmails'] = new Set([defaultUserEmail]);
        redisGuard['cacheExpiresAt'] = Date.now() + 60000;

        mockRedisService.get.mockRejectedValue(
          new Error('Redis connection timed out'),
        );

        const mockGcpClient = jest.fn();
        jest
          .spyOn(redisGuard['googleAuth'], 'getClient')
          .mockImplementation(mockGcpClient);

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/v1/admin/audit',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        const result = await redisGuard.canActivate(context);

        expect(result).toBe(true);
        expect(mockRedisService.get).toHaveBeenCalledWith(
          'admin:iam:authorized_emails:test-gcp-project',
        );
        expect(mockGcpClient).not.toHaveBeenCalled();
      });

      it('should gracefully handle Redis SET failure after GCP fetch', async () => {
        mockRedisService.get.mockResolvedValue(null);
        mockRedisService.set.mockRejectedValue(
          new Error('Redis readonly replica'),
        );

        const mockRequest = jest.fn().mockResolvedValue({
          data: {
            bindings: [
              {
                role: 'roles/owner',
                members: [`user:${defaultUserEmail}`],
              },
            ],
          },
        });

        jest.spyOn(redisGuard['googleAuth'], 'getClient').mockResolvedValue({
          request: mockRequest,
        } as any);

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/v1/admin/settings',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        const result = await redisGuard.canActivate(context);

        expect(result).toBe(true);
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRedisService.set).toHaveBeenCalledTimes(1);
      });

      it('should invalidate Redis cache key when clearIamCache is invoked', async () => {
        mockRedisService.del.mockResolvedValue(1);

        await redisGuard.clearIamCache();

        expect(mockRedisService.del).toHaveBeenCalledWith(
          'admin:iam:authorized_emails:test-gcp-project',
        );
      });

      it('should strip query strings from logged route metadata', async () => {
        jest
          .spyOn(redisGuard['oAuth2Client'] as any, 'verifyIdToken')
          .mockResolvedValue({
            getPayload: () => ({
              aud: 'https://api.breathaway.com',
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
            }),
          } as any);
        mockRedisService.get.mockResolvedValue(
          JSON.stringify([defaultUserEmail]),
        );

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/api/v1/admin/users?phoneNumber=9876543210',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        await redisGuard.canActivate(context);

        const contextLogger = mockLoggerService.forContext.mock.results[0]
          ?.value as { info: jest.Mock };
        expect(contextLogger.info).toHaveBeenCalledWith(
          'Admin successfully authenticated and authorized',
          expect.objectContaining({
            route: '/api/v1/admin/users',
          }),
        );
      });
    });

    describe('Step-up TOTP & AdminUser enforcement', () => {
      it('invokes AdminTotpService.enforceStepUp when @RequireAdminTotp metadata is present', async () => {
        const mockReflector = {
          getAllAndOverride: jest.fn().mockReturnValue({ mode: 'action' }),
        } as unknown as jest.Mocked<Reflector>;

        const mockTotpService = {
          enforceStepUp: jest.fn().mockResolvedValue(undefined),
          ensureActiveIfProvisioned: jest.fn().mockResolvedValue(undefined),
        } as unknown as jest.Mocked<AdminTotpService>;

        const totpGuard = new AdminOidcAuthGuard(
          mockLoggerService as unknown as LoggerService,
          configService,
          clsService,
          mockReflector,
          mockTotpService,
          undefined,
        );

        jest
          .spyOn(totpGuard['oAuth2Client'] as any, 'verifyIdToken')
          .mockResolvedValue({
            getPayload: () => ({
              aud: 'https://api.breathaway.com',
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
            }),
          } as any);

        jest.spyOn(totpGuard['googleAuth'], 'getClient').mockResolvedValue({
          request: jest.fn().mockResolvedValue({
            data: {
              bindings: [
                { role: 'roles/owner', members: [`user:${defaultUserEmail}`] },
              ],
            },
          }),
        } as any);

        const req: any = {
          headers: {
            authorization: 'Bearer valid.google.token',
            'x-admin-totp': '123456',
          },
          originalUrl: '/api/v1/admin/subscriptions/plans',
          method: 'POST',
        };
        const context = createMockExecutionContext(req);

        await expect(totpGuard.canActivate(context)).resolves.toBe(true);
        expect(mockTotpService.enforceStepUp).toHaveBeenCalledWith(
          req,
          expect.objectContaining({
            email: defaultUserEmail,
            sub: defaultUserSub,
          }),
          { mode: 'action' },
        );
        expect(
          mockTotpService.ensureActiveIfProvisioned,
        ).not.toHaveBeenCalled();
      });

      it('calls ensureActiveIfProvisioned on Tier 1 routes without @RequireAdminTotp', async () => {
        const mockReflector = {
          getAllAndOverride: jest.fn().mockReturnValue(undefined),
        } as unknown as jest.Mocked<Reflector>;

        const mockTotpService = {
          enforceStepUp: jest.fn(),
          ensureActiveIfProvisioned: jest.fn().mockResolvedValue(undefined),
        } as unknown as jest.Mocked<AdminTotpService>;

        const totpGuard = new AdminOidcAuthGuard(
          mockLoggerService as unknown as LoggerService,
          configService,
          clsService,
          mockReflector,
          mockTotpService,
          undefined,
        );

        jest
          .spyOn(totpGuard['oAuth2Client'] as any, 'verifyIdToken')
          .mockResolvedValue({
            getPayload: () => ({
              aud: 'https://api.breathaway.com',
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: defaultUserSub,
            }),
          } as any);

        jest.spyOn(totpGuard['googleAuth'], 'getClient').mockResolvedValue({
          request: jest.fn().mockResolvedValue({
            data: {
              bindings: [
                { role: 'roles/owner', members: [`user:${defaultUserEmail}`] },
              ],
            },
          }),
        } as any);

        const req: any = {
          headers: { authorization: 'Bearer valid.google.token' },
          originalUrl: '/api/v1/reports/trends',
          method: 'GET',
        };
        const context = createMockExecutionContext(req);

        await expect(totpGuard.canActivate(context)).resolves.toBe(true);
        expect(mockTotpService.ensureActiveIfProvisioned).toHaveBeenCalled();
        expect(mockTotpService.enforceStepUp).not.toHaveBeenCalled();
      });

      it('rejects tokens missing the Google sub claim', async () => {
        jest
          .spyOn(guard['oAuth2Client'] as any, 'verifyIdToken')
          .mockResolvedValue({
            getPayload: () => ({
              aud: 'https://api.breathaway.com',
              iss: 'https://accounts.google.com',
              email: defaultUserEmail,
              email_verified: true,
              sub: '',
            }),
          } as any);

        const context = createMockExecutionContext({
          headers: { authorization: 'Bearer token.without.sub' },
        });

        await expect(guard.canActivate(context)).rejects.toThrow(
          UnauthorizedException,
        );
      });
    });
  });
});
