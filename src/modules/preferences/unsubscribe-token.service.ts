import { createHmac, timingSafeEqual } from 'crypto';

import {
  Injectable,
  InternalServerErrorException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConsentChannel } from '@prisma/client';

import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';

/**
 * Claims embedded inside a signed email unsubscribe token.
 */
export interface UnsubscribeTokenPayload {
  /** Token schema version */
  v: 1;
  /** Target user ULID */
  sub: string;
  /** Communication channel being opted out */
  ch: typeof ConsentChannel.EMAIL;
  /** Explicit domain-separation purpose claim */
  purpose: 'email_unsubscribe';
  /** Issued-at Unix timestamp (seconds) */
  iat: number;
  /** Expiration Unix timestamp (seconds) */
  exp: number;
}

/**
 * Generates and verifies stateless HMAC-SHA256 compact tokens for one-click email unsubscribe links.
 *
 * Tokens use the `<base64url(payload)>.<base64url(hmac)>` format so they remain compact,
 * URL-safe, and tamper-proof without storing per-email state in PostgreSQL or Redis.
 */
@Injectable()
export class UnsubscribeTokenService extends BaseService {
  private static readonly TOKEN_FORMAT_REGEX =
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  private static readonly MAX_TOKEN_LENGTH = 1024;
  private static readonly TOKEN_PURPOSE = 'email_unsubscribe' as const;
  private static readonly KEY_DERIVATION_CONTEXT =
    'breathaway:email-unsubscribe:v1';
  private static readonly DEFAULT_TTL_DAYS = 90;
  private static readonly SECONDS_PER_DAY = 86400;

  private readonly signingKey: Buffer | null;
  private readonly ttlSeconds: number;

  constructor(
    loggerService: LoggerService,
    @Optional()
    private readonly configService?: ConfigService,
  ) {
    super(loggerService);

    this.signingKey = this.resolveSigningKey();

    const configuredTtlDays = Number(
      this.configService?.get<number>('UNSUBSCRIBE_TOKEN_TTL_DAYS') ??
        UnsubscribeTokenService.DEFAULT_TTL_DAYS,
    );
    const validTtlDays =
      Number.isFinite(configuredTtlDays) && configuredTtlDays >= 30
        ? configuredTtlDays
        : UnsubscribeTokenService.DEFAULT_TTL_DAYS;
    this.ttlSeconds = validTtlDays * UnsubscribeTokenService.SECONDS_PER_DAY;
  }

  /**
   * Generates a signed one-click email unsubscribe token for a specific user ID.
   *
   * @param userId - Target user ULID.
   * @param nowSeconds - Optional timestamp override (seconds) for deterministic testing.
   * @returns Compact URL-safe `<payload>.<signature>` token.
   */
  generateToken(userId: string, nowSeconds?: number): string {
    const trimmedUserId = userId?.trim();
    if (!trimmedUserId) {
      throw new InternalServerErrorException(
        'Cannot generate unsubscribe token without a valid userId',
      );
    }

    const key = this.requireSigningKey();
    const iat = nowSeconds ?? Math.floor(Date.now() / 1000);
    const payload: UnsubscribeTokenPayload = {
      v: 1,
      sub: trimmedUserId,
      ch: ConsentChannel.EMAIL,
      purpose: UnsubscribeTokenService.TOKEN_PURPOSE,
      iat,
      exp: iat + this.ttlSeconds,
    };

    const encodedPayload = Buffer.from(
      JSON.stringify(payload),
      'utf8',
    ).toString('base64url');
    const signature = this.sign(encodedPayload, key);

    return `${encodedPayload}.${signature}`;
  }

  /**
   * Verifies a signed unsubscribe token's HMAC-SHA256 signature, schema claims, and expiration.
   *
   * @param token - Raw query token received from the unsubscribe link or RFC 8058 request.
   * @param nowSeconds - Optional timestamp override (seconds) for deterministic testing.
   * @returns Verified token payload containing the target `userId` (`sub`).
   * @throws {UnauthorizedException} When the token is missing, malformed, tampered, or expired.
   */
  verifyToken(
    token?: string | null,
    nowSeconds?: number,
  ): UnsubscribeTokenPayload {
    if (!token || typeof token !== 'string') {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    const trimmedToken = token.trim();
    if (
      trimmedToken.length > UnsubscribeTokenService.MAX_TOKEN_LENGTH ||
      !UnsubscribeTokenService.TOKEN_FORMAT_REGEX.test(trimmedToken)
    ) {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    const [encodedPayload, providedSignature] = trimmedToken.split('.');
    const key = this.requireSigningKey();
    const expectedSignature = this.sign(encodedPayload, key);

    const providedBuf = Buffer.from(providedSignature, 'utf8');
    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    let parsed: unknown;
    try {
      const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    if (!this.isValidPayload(parsed)) {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    const currentSeconds = nowSeconds ?? Math.floor(Date.now() / 1000);
    if (parsed.exp <= currentSeconds) {
      throw new UnauthorizedException('Invalid or expired unsubscribe token');
    }

    return parsed;
  }

  private resolveSigningKey(): Buffer | null {
    const dedicatedSecret = this.configService
      ?.get<string>('UNSUBSCRIBE_TOKEN_SECRET')
      ?.trim();
    if (dedicatedSecret) {
      return Buffer.from(dedicatedSecret, 'utf8');
    }

    const jwtSecret = this.configService?.get<string>('JWT_SECRET')?.trim();
    if (jwtSecret) {
      // Domain-separate from JWT access/refresh signing keys via HMAC derivation
      return createHmac('sha256', jwtSecret)
        .update(UnsubscribeTokenService.KEY_DERIVATION_CONTEXT)
        .digest();
    }

    this.logger.warn(
      'Neither UNSUBSCRIBE_TOKEN_SECRET nor JWT_SECRET is configured — unsubscribe tokens will fail at runtime',
      { step: 'init_config_warning' },
    );
    return null;
  }

  private requireSigningKey(): Buffer {
    if (!this.signingKey) {
      throw new InternalServerErrorException(
        'Unsubscribe token signing secret is not configured',
      );
    }
    return this.signingKey;
  }

  private sign(encodedPayload: string, key: Buffer): string {
    return createHmac('sha256', key).update(encodedPayload).digest('base64url');
  }

  private isValidPayload(value: unknown): value is UnsubscribeTokenPayload {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }

    const candidate = value as Record<string, unknown>;
    return (
      candidate.v === 1 &&
      typeof candidate.sub === 'string' &&
      candidate.sub.trim().length > 0 &&
      candidate.ch === ConsentChannel.EMAIL &&
      candidate.purpose === UnsubscribeTokenService.TOKEN_PURPOSE &&
      typeof candidate.iat === 'number' &&
      Number.isFinite(candidate.iat) &&
      typeof candidate.exp === 'number' &&
      Number.isFinite(candidate.exp)
    );
  }
}
