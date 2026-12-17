import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { LoginTicket, OAuth2Client, TokenPayload } from 'google-auth-library';

import { LoggerService } from '@core/logger';

import { GcpOidcAuthGuard } from '../../guards/gcp-oidc-auth.guard';
import { createMockExecutionContext } from '../mocks/execution-context.mock';

describe(GcpOidcAuthGuard.name, () => {
  let guard: GcpOidcAuthGuard;
  let configService: jest.Mocked<ConfigService>;
  let contextualLogger: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    debug: jest.Mock;
    verbose: jest.Mock;
  };
  let loggerService: {
    forContext: jest.Mock;
  };

  const mockAudience = 'https://backend-service-at7g3x4m6q-el.a.run.app';
  const mockProjectId = 'breathaway-development';

  const spyOnVerifyIdToken = (): jest.SpyInstance =>
    jest.spyOn(
      OAuth2Client.prototype,
      'verifyIdToken',
    ) as unknown as jest.SpyInstance;

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    };

    loggerService = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockConfigService = {
      get: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GcpOidcAuthGuard,
        { provide: LoggerService, useValue: loggerService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    guard = module.get<GcpOidcAuthGuard>(GcpOidcAuthGuard);
    configService = module.get(ConfigService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  describe('canActivate', () => {
    it('should throw UnauthorizedException when Authorization header is missing', async () => {
      const context = createMockExecutionContext({
        headers: {},
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid or missing Bearer token'),
      );
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Missing or invalid Authorization header format',
        { step: 'authenticate' },
      );
    });

    it('should throw UnauthorizedException when Authorization header does not start with Bearer', async () => {
      const context = createMockExecutionContext({
        headers: {
          authorization: 'Basic dXNlcjpwYXNz',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid or missing Bearer token'),
      );
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Missing or invalid Authorization header format',
        { step: 'authenticate' },
      );
    });

    it('should throw UnauthorizedException when GCP_OIDC_AUDIENCE is not set', async () => {
      configService.get.mockReturnValue(undefined);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-jwt-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Server configuration error'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'GCP_OIDC_AUDIENCE environment variable is not set',
        { step: 'authenticate' },
      );
    });

    it('should throw UnauthorizedException when token verification fails', async () => {
      configService.get.mockReturnValue(mockAudience);

      spyOnVerifyIdToken().mockRejectedValue(
        new Error('Signature verification failed'),
      );

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer invalid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException when token payload is missing', async () => {
      configService.get.mockReturnValue(mockAudience);

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue(null),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException when token issuer is not Google accounts', async () => {
      configService.get.mockReturnValue(mockAudience);

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue({
          iss: 'https://attacker.example.com',
          aud: mockAudience,
          email:
            'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
          email_verified: true,
        }),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException when audience does not match configured GCP_OIDC_AUDIENCE', async () => {
      configService.get.mockReturnValue(mockAudience);

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue({
          iss: 'https://accounts.google.com',
          aud: 'https://different-service.a.run.app',
          email:
            'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
          email_verified: true,
        }),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException when email_verified is false', async () => {
      configService.get.mockReturnValue(mockAudience);

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue({
          iss: 'https://accounts.google.com',
          aud: mockAudience,
          email:
            'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
          email_verified: false,
        }),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException (confused deputy defense) when token is from a different GCP project', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        return undefined;
      });

      // Token generated by an attacker from a different GCP project targeting our URL audience
      const mockTicket = {
        getPayload: jest.fn().mockReturnValue({
          iss: 'https://accounts.google.com',
          aud: mockAudience,
          email:
            'attacker-service-account@malicious-project.iam.gserviceaccount.com',
          email_verified: true,
        }),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token-from-foreign-project',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should throw UnauthorizedException when GCP_PROJECT_ID is not configured (fail-closed)', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        return undefined;
      });

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue({
          iss: 'https://accounts.google.com',
          aud: mockAudience,
          email: 'some-sa@other-project.iam.gserviceaccount.com',
          email_verified: true,
        }),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const context = createMockExecutionContext({
        headers: {
          authorization: 'Bearer valid-token',
        },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('Invalid OIDC token'),
      );
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'OIDC verification failed',
        expect.objectContaining({ step: 'authenticate' }),
      );
    });

    it('should return true and attach oidcPayload when token is valid and issued for authorized project', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        return undefined;
      });

      const mockPayload: Partial<TokenPayload> = {
        iss: 'https://accounts.google.com',
        aud: mockAudience,
        email: 'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
        email_verified: true,
      };

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue(mockPayload),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const req: Record<string, unknown> = {
        headers: {
          authorization: 'Bearer valid-oidc-jwt',
        },
      };

      const context = createMockExecutionContext(req);

      const result = await guard.canActivate(context);

      expect(result).toBe(true);
      expect(req.oidcPayload).toEqual(mockPayload);
      expect(OAuth2Client.prototype.verifyIdToken).toHaveBeenCalledWith({
        idToken: 'valid-oidc-jwt',
        audience: mockAudience,
      });
    });

    it('should return true when token matches one of multiple configured GCP_OIDC_AUDIENCE values', async () => {
      const maintenanceAudience =
        'https://maintenance-service-at7g3x4m6q-el.a.run.app';
      const multiAudience = `${mockAudience}, ${maintenanceAudience}`;

      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return multiAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        return undefined;
      });

      const mockPayload: Partial<TokenPayload> = {
        iss: 'accounts.google.com',
        aud: maintenanceAudience,
        email:
          'scheduler-invoker@breathaway-development.iam.gserviceaccount.com',
        email_verified: true,
      };

      const mockTicket = {
        getPayload: jest.fn().mockReturnValue(mockPayload),
      } as unknown as LoginTicket;

      spyOnVerifyIdToken().mockResolvedValue(mockTicket);

      const req: Record<string, unknown> = {
        headers: {
          authorization: 'Bearer valid-oidc-jwt',
        },
      };

      const context = createMockExecutionContext(req);

      const result = await guard.canActivate(context);

      expect(result).toBe(true);
      expect(OAuth2Client.prototype.verifyIdToken).toHaveBeenCalledWith({
        idToken: 'valid-oidc-jwt',
        audience: [mockAudience, maintenanceAudience],
      });
      expect(req.oidcPayload).toEqual(mockPayload);
    });

    it('should reject service accounts outside GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS allowlist', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        if (key === 'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS') {
          return 'pubsub-invoker@breathaway-development.iam.gserviceaccount.com';
        }
        return undefined;
      });

      const mockPayload: Partial<TokenPayload> = {
        iss: 'accounts.google.com',
        aud: mockAudience,
        email:
          'scheduler-invoker@breathaway-development.iam.gserviceaccount.com',
        email_verified: true,
      };
      spyOnVerifyIdToken().mockResolvedValue({
        getPayload: jest.fn().mockReturnValue(mockPayload),
      } as unknown as LoginTicket);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid-oidc-jwt' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should fail-closed when GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS is configured with only whitespace or commas', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        if (key === 'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS') return ' , , ';
        return undefined;
      });

      const mockPayload: Partial<TokenPayload> = {
        iss: 'accounts.google.com',
        aud: mockAudience,
        email: 'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
        email_verified: true,
      };
      spyOnVerifyIdToken().mockResolvedValue({
        getPayload: jest.fn().mockReturnValue(mockPayload),
      } as unknown as LoginTicket);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid-oidc-jwt' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should log a warning in production when GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS is unset', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'GCP_OIDC_AUDIENCE') return mockAudience;
        if (key === 'GCP_PROJECT_ID') return mockProjectId;
        if (key === 'NODE_ENV') return 'production';
        return undefined;
      });

      const mockPayload: Partial<TokenPayload> = {
        iss: 'accounts.google.com',
        aud: mockAudience,
        email: 'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
        email_verified: true,
      };
      spyOnVerifyIdToken().mockResolvedValue({
        getPayload: jest.fn().mockReturnValue(mockPayload),
      } as unknown as LoginTicket);

      const context = createMockExecutionContext({
        headers: { authorization: 'Bearer valid-oidc-jwt' },
      });

      const result = await guard.canActivate(context);

      expect(result).toBe(true);
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS is not configured',
        ),
        expect.objectContaining({
          step: 'authenticate',
          email:
            'pubsub-invoker@breathaway-development.iam.gserviceaccount.com',
        }),
      );
    });
  });
});
