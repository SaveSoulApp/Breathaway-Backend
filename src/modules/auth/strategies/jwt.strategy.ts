import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { PrismaService } from '@infrastructure/database/prisma.service';

import { JwtAuthCacheService } from '../services/jwt-auth-cache.service';
import { assertUserStatusActive } from '../utils/user-status.utils';

interface JwtPayload {
  sub: string;
  email?: string;
  jti: string;
  familyId: string;
  iat?: number;
  token_type?: string;
  [key: string]: unknown;
}

/**
 * Passport strategy validating JSON Web Tokens (JWT) provided in Bearer Authorization headers.
 *
 * Verifies the token signature, audience, and expiration constraints. Employs a Redis-backed
 * short-TTL cache for active user checks to keep authorization latency under 1ms, falling back
 * to PostgreSQL to verify that the user account exists and has not been deactivated or soft-deleted.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly jwtAuthCacheService: JwtAuthCacheService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      algorithms: ['HS256'],
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
      audience: configService.getOrThrow<string>('JWT_AUDIENCE'),
      issuer: configService.get<string>('JWT_ISSUER'),
    });
  }

  /**
   * Validates decoded JWT payloads against the active user cache and PostgreSQL database.
   *
   * Rejects requests if the user has been deleted or deactivated (resolving OWASP CWE-613).
   *
   * @param payload - Decoded JWT claims.
   * @returns An authenticated request user shape (`userId`, `email`, `jti`, `familyId`).
   * @throws {UnauthorizedException} When the user does not exist or has been soft-deleted.
   */
  async validate(payload: Partial<JwtPayload>) {
    if (
      typeof payload?.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.jti !== 'string' ||
      payload.jti.length === 0 ||
      typeof payload.familyId !== 'string' ||
      payload.familyId.length === 0 ||
      typeof payload.token_type === 'string'
    ) {
      throw new UnauthorizedException('Invalid access token claims');
    }

    // 1 & 2. Check explicit revocation (JTI, familyId, revokedBefore) and active cache in parallel
    const [isRevoked, isCachedActive] = await Promise.all([
      this.jwtAuthCacheService.isTokenRevoked(payload.jti, {
        familyId: payload.familyId,
        userId: payload.sub,
        iat: typeof payload.iat === 'number' ? payload.iat : undefined,
      }),
      this.jwtAuthCacheService.isUserActive(payload.sub, payload.jti),
    ]);

    if (isRevoked) {
      throw new UnauthorizedException('Session has been revoked');
    }

    if (isCachedActive) {
      return {
        userId: payload.sub,
        email: payload.email,
        jti: payload.jti,
        familyId: payload.familyId,
      };
    }

    // 3. Cache miss or cache disabled/unavailable: verify active user and session family in PostgreSQL
    const user = await this.prisma.user.findFirst({
      where: {
        id: payload.sub,
        deletedAt: null,
      },
      select: {
        id: true,
        status: true,
        suspendedUntil: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException(
        'User account is invalid or has been deactivated',
      );
    }

    assertUserStatusActive(user);

    if (typeof this.prisma.userSession?.findFirst === 'function') {
      const activeSession = await this.prisma.userSession.findFirst({
        where: {
          userId: payload.sub,
          familyId: payload.familyId,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      });

      if (!activeSession) {
        throw new UnauthorizedException('Session has been revoked');
      }
    }

    // 4. Populate Redis cache for subsequent requests within the configured TTL
    await this.jwtAuthCacheService.setUserActive(payload.sub, payload.jti);

    return {
      userId: payload.sub,
      email: payload.email,
      jti: payload.jti,
      familyId: payload.familyId,
    };
  }
}
