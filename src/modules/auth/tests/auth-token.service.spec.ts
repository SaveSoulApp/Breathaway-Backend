jest.mock('nanoid', () => ({
  nanoid: () => 'mocked-id',
}));

import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { User, UserStatus } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { RedisService } from '@infrastructure/redis';
import { AuditActionType } from '@modules/audit/dto';

import {
  AccountBannedException,
  AccountSuspendedException,
} from '../application/exceptions';
import {
  AUTH_REFRESH_GRACE_PREFIX,
  ROTATION_GRACE_PERIOD_MS,
  ROTATION_GRACE_TTL_SECONDS,
} from '../constants';
import { AuthTokenService } from '../services/auth-token.service';
import { JwtAuthCacheService } from '../services/jwt-auth-cache.service';

describe('AuthTokenService', () => {
  let service: AuthTokenService;
  let clsService: { get: jest.Mock };
  let jwtService: { sign: jest.Mock; verify: jest.Mock; decode: jest.Mock };
  let configService: { get: jest.Mock; getOrThrow: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let jwtAuthCacheService: { revokeUser: jest.Mock };
  let redisClient: {
    get: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
    isConfigured: boolean;
  };
  let prisma: {
    $transaction: jest.Mock;
    userSession: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    user: {
      findFirst: jest.Mock;
    };
  };

  const mockUser: User = {
    id: 'user-auth-123',
    countryCode: 'US',
    status: UserStatus.ACTIVE,
    suspendedUntil: null,
    bannedAt: null,
    statusReason: null,
    deletedAt: null,
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
  };

  const mockLogger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    event: jest.fn(),
  };

  beforeEach(async () => {
    clsService = { get: jest.fn() };
    jwtService = {
      sign: jest.fn().mockReturnValue('mock-jwt-token'),
      verify: jest.fn(),
      decode: jest.fn(),
    };
    configService = {
      get: jest.fn((key: string, defaultVal?: unknown) => {
        if (key === 'JWT_ISSUER') return 'breathaway-issuer';
        if (key === 'JWT_AUDIENCE') return 'breathaway-client';
        if (key === 'JWT_EXPIRES_IN') return '60m';
        if (key === 'JWT_REFRESH_EXPIRES_IN') return '14d';
        return defaultVal;
      }),
      getOrThrow: jest.fn((key: string) => {
        if (key === 'JWT_AUDIENCE') return 'breathaway-client';
        if (key === 'JWT_SECRET') return 'secret';
        return 'test-val';
      }),
    };
    eventEmitter = { emit: jest.fn() };
    redisClient = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
      isConfigured: true,
    };
    prisma = {
      $transaction: jest.fn((callback) => callback(prisma)),
      userSession: {
        create: jest.fn().mockResolvedValue({ id: 'session-123' }),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'session-123' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: {
        findFirst: jest.fn(),
      },
    };

    jwtAuthCacheService = {
      revokeUser: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthTokenService,
        { provide: ClsService, useValue: clsService },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: configService },
        { provide: PrismaService, useValue: prisma },
        { provide: RedisService, useValue: redisClient },
        { provide: JwtAuthCacheService, useValue: jwtAuthCacheService },
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
      ],
    }).compile();

    service = module.get<AuthTokenService>(AuthTokenService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('generateAuthResponse', () => {
    it('should generate tokens, persist session, and emit user login audit log without metadata', async () => {
      // Act
      const result = await service.generateAuthResponse(mockUser);

      // Assert
      expect(result).toEqual({
        userId: 'user-auth-123',
        tokenType: 'Bearer',
        accessToken: 'mock-jwt-token',
        expiresIn: 3600,
        refreshToken: 'mock-jwt-token',
        refreshTokenExpiresAt: expect.any(String),
      });
      expect(prisma.userSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-auth-123',
          jti: 'mocked-id',
          tokenHash: expect.any(Buffer),
          familyId: 'mocked-id',
        }),
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          actionType: AuditActionType.USER_LOGIN,
          userId: 'user-auth-123',
        }),
      );
    });

    it('should include metadata in audit log and preserve familyId when provided', async () => {
      // Arrange
      const metadata = {
        ipAddress: '1.2.3.4',
        deviceId: 'device-1',
        familyId: 'existing-family',
      };

      // Act
      const result = await service.generateAuthResponse(mockUser, metadata);

      // Assert
      expect(result.accessToken).toBe('mock-jwt-token');
      expect(prisma.userSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          familyId: 'existing-family',
          deviceId: 'device-1',
          ipAddress: '1.2.3.4',
        }),
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          actionType: AuditActionType.USER_LOGIN,
          userId: 'user-auth-123',
          metadata,
        }),
      );
    });

    it('should fallback to CLS context for ipAddress, userAgent, and deviceId when not in metadata', async () => {
      // Arrange
      clsService.get.mockImplementation((key: string) => {
        if (key === 'ipAddress') return '198.51.100.5';
        if (key === 'userAgent') return 'CustomAgent/2.0';
        if (key === 'deviceId') return 'cls-device-id';
        return undefined;
      });

      // Act
      await service.generateAuthResponse(mockUser);

      // Assert
      expect(prisma.userSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-auth-123',
          ipAddress: '198.51.100.5',
          userAgent: 'CustomAgent/2.0',
          deviceId: 'cls-device-id',
        }),
      });
    });

    it('should successfully sign and verify tokens using real JwtService without options conflict', async () => {
      const realJwtService = new JwtService({ secret: 'test-secret' });
      const realService = new AuthTokenService(
        { forContext: jest.fn().mockReturnValue(mockLogger) } as any,
        realJwtService,
        configService as any,
        prisma as any,
        redisClient as any,
      );
      Object.assign(realService, { cls: clsService, eventEmitter });

      const result = await realService.generateAuthResponse(mockUser);

      expect(result.accessToken).toBeDefined();
      expect(result.refreshToken).toBeDefined();

      const decodedAccess = realJwtService.verify(result.accessToken!, {
        audience: 'breathaway-client',
        issuer: 'breathaway-issuer',
      });
      expect(decodedAccess.sub).toBe('user-auth-123');
      expect(decodedAccess.aud).toBe('breathaway-client');

      const decodedRefresh = realJwtService.verify(result.refreshToken!, {
        audience: 'breathaway-client:refresh',
        issuer: 'breathaway-issuer',
      });
      expect(decodedRefresh.sub).toBe('user-auth-123');
      expect(decodedRefresh.aud).toBe('breathaway-client:refresh');
      expect(decodedRefresh.token_type).toBe('refresh');
      expect(decodedRefresh.familyId).toBeDefined();

      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-real',
        userId: 'user-auth-123',
        jti: decodedRefresh.jti,
        familyId: decodedRefresh.familyId,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);

      const refreshedResult = await realService.refreshToken({
        refreshToken: result.refreshToken!,
      });

      expect(refreshedResult.accessToken).toBeDefined();
      expect(refreshedResult.refreshToken).toBeDefined();
    });
  });

  describe('refreshToken', () => {
    it('should rotate tokens successfully and cache the response in Redis and memory', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'valid-jti',
        familyId: 'family-1',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-1',
        userId: 'user-auth-123',
        jti: 'valid-jti',
        familyId: 'family-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);

      // Act
      const result = await service.refreshToken({
        refreshToken: 'valid-refresh-token',
      });

      // Assert
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(result.accessToken).toBe('mock-jwt-token');
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { id: 'session-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prisma.userSession.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          familyId: 'family-1',
        }),
      });
      // Assert caching in Redis with TTL
      expect(redisClient.set).toHaveBeenCalledWith(
        `${AUTH_REFRESH_GRACE_PREFIX}valid-jti`,
        JSON.stringify(result),
        'EX',
        ROTATION_GRACE_TTL_SECONDS,
      );
    });

    it('should return cached response during grace window without revoking family or creating new sessions', async () => {
      // Arrange
      const cachedPayload = {
        userId: 'user-auth-123',
        tokenType: 'Bearer' as const,
        accessToken: 'already-issued-access-token',
        expiresIn: 900,
        refreshToken: 'already-issued-refresh-token',
        refreshTokenExpiresAt: new Date(Date.now() + 100000).toISOString(),
      };
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'recent-jti',
        familyId: 'family-grace',
        token_type: 'refresh',
      });
      // Token was revoked 500ms ago (well within ROTATION_GRACE_PERIOD_MS of 10s)
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-recent',
        userId: 'user-auth-123',
        jti: 'recent-jti',
        familyId: 'family-grace',
        revokedAt: new Date(Date.now() - 500),
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);
      redisClient.get.mockResolvedValue(JSON.stringify(cachedPayload));

      // Act
      const result = await service.refreshToken({
        refreshToken: 'recent-refresh-token',
      });

      // Assert
      expect(result).toEqual(cachedPayload);
      // Verify family was NOT revoked
      expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
      // Verify no new session was created
      expect(prisma.userSession.create).not.toHaveBeenCalled();
      // Verify no new transaction was executed
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should poll and resolve cached response if revoked token arrives before Redis write finishes (sub-second race)', async () => {
      // Arrange
      const cachedPayload = {
        userId: 'user-auth-123',
        tokenType: 'Bearer' as const,
        accessToken: 'already-issued-access-token',
        expiresIn: 900,
        refreshToken: 'already-issued-refresh-token',
        refreshTokenExpiresAt: new Date(Date.now() + 100000).toISOString(),
      };
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'sub-second-jti',
        familyId: 'family-sub-second',
        token_type: 'refresh',
      });
      // Token was revoked just 50ms ago by another concurrent instance
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-sub-second',
        userId: 'user-auth-123',
        jti: 'sub-second-jti',
        familyId: 'family-sub-second',
        revokedAt: new Date(Date.now() - 50),
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);
      // Redis returns null on first attempt (in-flight write), then returns cached payload on retry
      redisClient.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(JSON.stringify(cachedPayload));

      // Act
      const result = await service.refreshToken({
        refreshToken: 'sub-second-refresh-token',
      });

      // Assert
      expect(result).toEqual(cachedPayload);
      expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(redisClient.get).toHaveBeenCalledTimes(2);
    });

    it('should reject refresh within grace window if user account has been deactivated', async () => {
      // Arrange
      const cachedPayload = {
        userId: 'user-auth-123',
        tokenType: 'Bearer' as const,
        accessToken: 'already-issued-access-token',
        expiresIn: 900,
        refreshToken: 'already-issued-refresh-token',
        refreshTokenExpiresAt: new Date(Date.now() + 100000).toISOString(),
      };
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'recent-jti',
        familyId: 'family-grace',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-recent',
        userId: 'user-auth-123',
        jti: 'recent-jti',
        familyId: 'family-grace',
        revokedAt: new Date(Date.now() - 500),
        expiresAt: new Date(Date.now() + 100000),
      });
      redisClient.get.mockResolvedValue(JSON.stringify(cachedPayload));
      prisma.user.findFirst.mockResolvedValue(null); // Deactivated account!

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'recent-refresh-token' }),
      ).rejects.toThrow('User account is invalid or has been deactivated');
    });

    it('should reject refreshToken with AccountBannedException when user is BANNED', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'active-jti',
        familyId: 'family-1',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-1',
        userId: 'user-auth-123',
        jti: 'active-jti',
        familyId: 'family-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue({
        ...mockUser,
        status: UserStatus.BANNED,
      });

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }),
      ).rejects.toThrow(AccountBannedException);
    });

    it('should reject refreshToken with AccountSuspendedException when user is actively SUSPENDED', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'active-jti',
        familyId: 'family-1',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-1',
        userId: 'user-auth-123',
        jti: 'active-jti',
        familyId: 'family-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue({
        ...mockUser,
        status: UserStatus.SUSPENDED,
        suspendedUntil: new Date(Date.now() + 60000),
      });

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }),
      ).rejects.toThrow(AccountSuspendedException);
    });

    it('should trigger reuse detection and revoke family when an already-revoked token is presented after grace window', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'revoked-jti',
        familyId: 'family-breached',
        token_type: 'refresh',
      });
      // Revoked 20 seconds ago (exceeds ROTATION_GRACE_PERIOD_MS of 10s)
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-compromised',
        userId: 'user-auth-123',
        jti: 'revoked-jti',
        familyId: 'family-breached',
        revokedAt: new Date(Date.now() - 20000),
        expiresAt: new Date(Date.now() + 100000),
      });

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'stolen-token' }),
      ).rejects.toThrow(UnauthorizedException);

      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: {
          familyId: 'family-breached',
          userId: 'user-auth-123',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'SESSION_FAMILY_REVOKED',
          userId: 'user-auth-123',
          actorType: 'SYSTEM',
          metadata: expect.objectContaining({
            familyId: 'family-breached',
            reason: 'token_reuse_detected',
          }),
        }),
      );
    });

    it('should resolve CAS race condition by polling and returning the winning request cached response', async () => {
      // Arrange
      const cachedWinningPayload = {
        userId: 'user-auth-123',
        tokenType: 'Bearer' as const,
        accessToken: 'winner-access-token',
        expiresIn: 900,
        refreshToken: 'winner-refresh-token',
        refreshTokenExpiresAt: new Date(Date.now() + 100000).toISOString(),
      };
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'race-jti',
        familyId: 'family-race',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-race',
        userId: 'user-auth-123',
        jti: 'race-jti',
        familyId: 'family-race',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);
      // Simulate CAS failure: another parallel request already updated revokedAt
      prisma.userSession.updateMany.mockResolvedValueOnce({ count: 0 });
      // Redis returns null on first check, then returns cached payload
      redisClient.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(JSON.stringify(cachedWinningPayload));

      // Act
      const result = await service.refreshToken({
        refreshToken: 'concurrent-token',
      });

      // Assert
      expect(result).toEqual(cachedWinningPayload);
      // Verify CAS update was attempted
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { id: 'session-race', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      // Verify family was NOT revoked because race condition resolved cleanly via cache
      expect(prisma.userSession.updateMany).toHaveBeenCalledTimes(1);
    });

    it('should simulate a race condition between two parallel requests where the second request polls and receives the correct cached response from the first', async () => {
      // Arrange
      const sharedJti = 'concurrent-race-jti';
      const sharedFamilyId = 'family-concurrent-race';
      const cacheKey = `${AUTH_REFRESH_GRACE_PREFIX}${sharedJti}`;

      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: sharedJti,
        familyId: sharedFamilyId,
        token_type: 'refresh',
      });

      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-concurrent-race',
        userId: 'user-auth-123',
        jti: sharedJti,
        familyId: sharedFamilyId,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });

      prisma.user.findFirst.mockResolvedValue(mockUser);

      // Simulate atomic CAS at PostgreSQL layer:
      // Request 1 wins the atomic CAS (count: 1)
      // Request 2 loses the atomic CAS (count: 0) because Request 1 has already marked the session revoked
      prisma.userSession.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      // Mock Redis service storage to simulate async propagation and cross-container isolation
      const redisStorage: Record<string, string> = {};
      let pollAttempts = 0;

      redisClient.set.mockImplementation(async (key: string, value: string) => {
        redisStorage[key] = value;
        return 'OK';
      });

      redisClient.get.mockImplementation(async (key: string) => {
        pollAttempts++;
        // Simulate that on the initial poll attempt (attempt 1), the winning request's write
        // to Redis was still in-flight, so it returns null.
        // On attempt 2, the write has completed and Redis returns the cached payload.
        if (pollAttempts === 1) {
          return null;
        }
        return redisStorage[key] ?? null;
      });

      // Act: Dispatch both refresh requests concurrently (simulating simultaneous calls from two serverless instances)
      const [firstResult, secondResult] = await Promise.all([
        service.refreshToken({ refreshToken: 'shared-race-token' }),
        service.refreshToken({ refreshToken: 'shared-race-token' }),
      ]);

      // Assert: Both requests succeed and resolve with the exact same token pair
      expect(firstResult).toBeDefined();
      expect(secondResult).toBeDefined();
      expect(secondResult).toEqual(firstResult);

      // Verify atomic CAS updates were attempted by both requests
      expect(prisma.userSession.updateMany).toHaveBeenCalledTimes(2);
      expect(prisma.userSession.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'session-concurrent-race', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prisma.userSession.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'session-concurrent-race', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });

      // Verify only one new session was created in the database (no branching token trees)
      expect(prisma.userSession.create).toHaveBeenCalledTimes(1);

      // Verify Redis was written to by the winning request with grace TTL
      expect(redisClient.set).toHaveBeenCalledWith(
        cacheKey,
        JSON.stringify(firstResult),
        'EX',
        ROTATION_GRACE_TTL_SECONDS,
      );

      // Verify the second request indeed polled Redis (twice: once in-flight, once resolved)
      expect(pollAttempts).toBe(2);
      expect(redisClient.get).toHaveBeenCalledWith(cacheKey);

      // Verify no session family breach was triggered
      expect(prisma.userSession.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ familyId: sharedFamilyId }),
        }),
      );
    });

    it('should revoke family if CAS race condition cache remains unresolved after retries', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'failed-race-jti',
        familyId: 'family-failed-race',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-failed-race',
        userId: 'user-auth-123',
        jti: 'failed-race-jti',
        familyId: 'family-failed-race',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);
      // Simulate CAS failure
      prisma.userSession.updateMany.mockResolvedValueOnce({ count: 0 });
      // Redis never yields a cached value
      redisClient.get.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'concurrent-token' }),
      ).rejects.toThrow(UnauthorizedException);

      // Verify second call revoked the entire family scoped by userId
      expect(prisma.userSession.updateMany).toHaveBeenNthCalledWith(2, {
        where: {
          familyId: 'family-failed-race',
          userId: 'user-auth-123',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('should fall back to in-memory cache if Redis is unavailable or throws', async () => {
      // Arrange
      redisClient.set.mockRejectedValue(new Error('Redis connection lost'));
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'memory-fallback-jti',
        familyId: 'family-memory',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-memory',
        userId: 'user-auth-123',
        jti: 'memory-fallback-jti',
        familyId: 'family-memory',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(mockUser);

      // Act 1: Initial rotation succeeds despite Redis error (cached locally in memory)
      const firstResult = await service.refreshToken({
        refreshToken: 'token-1',
      });
      expect(firstResult.accessToken).toBe('mock-jwt-token');

      // Act 2: Immediate concurrent call presenting same token should be served from memory
      redisClient.get.mockRejectedValue(new Error('Redis connection lost'));
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-memory',
        userId: 'user-auth-123',
        jti: 'memory-fallback-jti',
        familyId: 'family-memory',
        revokedAt: new Date(Date.now() - 100), // Revoked 100ms ago
        expiresAt: new Date(Date.now() + 100000),
      });

      const secondResult = await service.refreshToken({
        refreshToken: 'token-1',
      });

      // Assert: Second call served identically from local in-memory fallback
      expect(secondResult).toEqual(firstResult);
      expect(prisma.userSession.create).toHaveBeenCalledTimes(1); // Only created on first call
    });

    it('should treat Redis as authoritative and not fall back to local memory on explicit cache miss', async () => {
      // Arrange: Seed an entry in local inMemoryGraceCache
      const staleJti = 'stale-memory-jti';
      (service as any).inMemoryGraceCache.set(staleJti, {
        response: { accessToken: 'stale-token' },
        expiresAt: Date.now() + 10000,
      });

      // When Redis is configured and returns null (explicit cache miss)
      redisClient.get.mockResolvedValue(null);

      // Act
      const result = await (service as any).getCachedRotatedResponse(staleJti);

      // Assert: Must return null directly from Redis miss, completely ignoring the stale in-memory entry
      expect(result).toBeNull();
      expect(redisClient.get).toHaveBeenCalledWith(
        `${AUTH_REFRESH_GRACE_PREFIX}${staleJti}`,
      );
    });

    it('should prevent cross-instance replay after session revocation clears the distributed Redis key', async () => {
      // Arrange
      const revokedJti = 'revoked-after-logout-jti';
      const familyId = 'family-logout-test';

      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: revokedJti,
        familyId,
        token_type: 'refresh',
      });

      // Session was revoked 500ms ago (within grace window duration, but explicitly revoked upon signout)
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-revoked-logout',
        userId: 'user-auth-123',
        jti: revokedJti,
        familyId,
        revokedAt: new Date(Date.now() - 500),
        expiresAt: new Date(Date.now() + 100000),
      });

      // Redis key was deleted during logout
      redisClient.get.mockResolvedValue(null);

      // Act & Assert: Attempting to refresh with the revoked token must trigger breach containment
      await expect(
        service.refreshToken({ refreshToken: 'revoked-after-logout-token' }),
      ).rejects.toThrow(UnauthorizedException);

      // Verify the entire session family was revoked on reuse
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ familyId }),
        }),
      );
    });

    it('should throw UnauthorizedException when refresh token is expired', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'expired-jti',
        familyId: 'family-1',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-1',
        userId: 'user-auth-123',
        jti: 'expired-jti',
        familyId: 'family-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() - 5000), // EXPIRED!
      });

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'expired-token' }),
      ).rejects.toThrow('Refresh token has expired');
    });

    it('should throw UnauthorizedException when user has been soft-deleted', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'valid-jti',
        familyId: 'family-1',
        token_type: 'refresh',
      });
      prisma.userSession.findUnique.mockResolvedValue({
        id: 'session-1',
        userId: 'user-auth-123',
        jti: 'valid-jti',
        familyId: 'family-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      prisma.user.findFirst.mockResolvedValue(null); // Deleted user!

      // Act & Assert
      await expect(
        service.refreshToken({ refreshToken: 'valid-token' }),
      ).rejects.toThrow('User account is invalid or has been deactivated');
    });
  });

  describe('revokeSession', () => {
    it('should revoke all active sessions for user when no token is provided', async () => {
      // Act
      await service.revokeSession('user-auth-123');

      // Assert
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-auth-123', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(jwtAuthCacheService.revokeUser).toHaveBeenCalledWith(
        'user-auth-123',
      );
    });

    it('should revoke specific family lineage and purge grace cache when refresh token is provided', async () => {
      // Arrange
      jwtService.verify.mockReturnValue({
        sub: 'user-auth-123',
        jti: 'logout-jti',
        familyId: 'target-family',
      });

      // Act
      await service.revokeSession('user-auth-123', 'some-refresh-token');

      // Assert
      expect(redisClient.del).toHaveBeenCalledWith(
        `${AUTH_REFRESH_GRACE_PREFIX}logout-jti`,
      );
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-auth-123',
          familyId: 'target-family',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect(jwtAuthCacheService.revokeUser).toHaveBeenCalledWith(
        'user-auth-123',
      );
    });
  });

  describe('cleanExpiredMemoryEntries', () => {
    it('should evict expired entries when map size exceeds threshold', () => {
      const cache = (service as any).inMemoryGraceCache;
      cache.clear();

      const now = Date.now();
      // Populate 250 expired entries
      for (let i = 0; i < 250; i++) {
        cache.set(`expired-${i}`, {
          response: {} as any,
          expiresAt: now - 1000,
        });
      }

      // Populate 10 valid entries
      for (let i = 0; i < 10; i++) {
        cache.set(`valid-${i}`, {
          response: {} as any,
          expiresAt: now + 60000,
        });
      }

      expect(cache.size).toBe(260);
      (service as any).cleanExpiredMemoryEntries();
      expect(cache.size).toBe(10);
    });

    it('should enforce hard cap of 1000 entries and evict oldest when unexpired count exceeds cap', () => {
      const cache = (service as any).inMemoryGraceCache;
      cache.clear();

      const future = Date.now() + 60000;
      // Populate 1050 unexpired entries
      for (let i = 0; i < 1050; i++) {
        cache.set(`jti-${i}`, {
          response: {} as any,
          expiresAt: future,
        });
      }

      expect(cache.size).toBe(1050);
      (service as any).cleanExpiredMemoryEntries();
      expect(cache.size).toBe(1000);
      // First 50 entries should have been evicted (FIFO order)
      expect(cache.has('jti-0')).toBe(false);
      expect(cache.has('jti-49')).toBe(false);
      expect(cache.has('jti-50')).toBe(true);
      expect(cache.has('jti-1049')).toBe(true);
    });
  });
});
