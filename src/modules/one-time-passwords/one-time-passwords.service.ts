import { randomInt } from 'crypto';

import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { wordList } from 'random-word-slugs/dist/words';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { hashString } from '@core/crypto/crypto.utils';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { RedisService } from '@infrastructure/redis';
import { AuditActionType } from '@modules/audit/dto';

import {
  InvalidOtpException,
  OtpRateLimitExceededException,
} from './application/exceptions';
import { OtpMessageGenerator } from './utils/otp-message-generator.util';

const OTP_ADJECTIVES = wordList.adjective
  .map((entry) => entry.word)
  .filter((word) => /^[a-z]{2,25}$/.test(word));
const OTP_NOUNS = wordList.noun
  .map((entry) => entry.word)
  .filter((word) => /^[a-z]{2,25}$/.test(word));

/**
 * Manages the full lifecycle of short-lived, single-use OTPs backed by Redis.
 *
 * OTPs are generated as human-readable 3-word kebab-slug strings using Node's CSPRNG
 * (`crypto.randomInt`) over the slug dictionary, immediately hashed with SHA-256 before
 * storage so the plain-text value is never persisted, and consumed atomically via Redis
 * `GETDEL`. A per-user rate-limit key prevents burst generation within `OTP_RATE_LIMIT_TTL`.
 */
@Injectable()
export class OneTimePasswordsService extends BaseService {
  private readonly otpTtl: number;
  private readonly otpRateLimitTtl: number;
  private readonly generateId: () => string;

  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
  ) {
    super(logger);
    this.otpTtl = parseInt(
      this.configService.get<string>('OTP_TTL') || '900',
      10,
    );
    this.otpRateLimitTtl = parseInt(
      this.configService.get<string>('OTP_RATE_LIMIT_TTL') || '60',
      10,
    );
    this.generateId = () => {
      const w1 = OTP_ADJECTIVES[randomInt(OTP_ADJECTIVES.length)];
      const w2 = OTP_ADJECTIVES[randomInt(OTP_ADJECTIVES.length)];
      const w3 = OTP_NOUNS[randomInt(OTP_NOUNS.length)];
      return `${w1}-${w2}-${w3}`;
    };
  }

  /**
   * Generates a readable slug OTP, stores its hash in Redis keyed by the hash,
   * and sets a per-user rate-limit sentinel — returning the plain-text OTP once.
   *
   * The plain-text OTP is never persisted; only its hash is stored, ensuring that
   * even a Redis breach cannot reveal valid tokens. An audit event is emitted to
   * record the issuance against the user's activity log.
   *
   * @param userId - ULID of the authenticated user requesting the OTP.
   * @returns The plain-text OTP, synthesized natural-language message, and TTL in seconds (`OTP_TTL`, default 900).
   * @throws {OtpRateLimitExceededException} When a rate-limit key for this user already
   *   exists in Redis (i.e., another OTP was generated within `OTP_RATE_LIMIT_TTL`).
   */
  async generateAndStoreOtp(
    userId: string,
  ): Promise<{ otp: string; message: string; expiresIn: number }> {
    if (!this.redisService.isConfigured) {
      throw new ServiceUnavailableException(
        'OTP storage is unavailable: Redis is not configured',
      );
    }

    const rateLimitKey = await this.checkForRateLimits(userId);

    const plainOtp = this.generateId();
    const hashedOtp = hashString(plainOtp);
    const message = OtpMessageGenerator.generateMessage(plainOtp);

    const redisKey = `otp:${hashedOtp}`;

    const ctx = { userId };

    try {
      // Store in Redis with TTL (EX requires time in seconds)
      await this.redisService.set(redisKey, userId, 'EX', this.otpTtl);

      // Set rate limit key for user
      await this.redisService.set(
        rateLimitKey,
        userId,
        'EX',
        this.otpRateLimitTtl,
      );

      this.logger.debug('Generated and stored OTP', {
        ...ctx,
        step: 'persist_otp',
        otpTtl: this.otpTtl,
        rateLimitTtl: this.otpRateLimitTtl,
      });
    } catch (error) {
      this.logger.error('Failed to store OTP in Redis', {
        ...ctx,
        step: 'persist_otp',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.IDENTITY_OTP_SENT,
      userId: userId,
      metadata: {
        channel: 'instagram_dm',
      },
    });

    return { otp: plainOtp, message, expiresIn: this.otpTtl };
  }

  /**
   * Validates a plaintext OTP against Redis and consumes it by deleting the key,
   * ensuring single-use enforcement across sequential `get` and `del` operations.
   *
   * The plaintext is hashed before the Redis lookup; an absent key indicates
   * the OTP was never issued, has already been consumed, or has expired.
   *
   * @param plainOtp - The raw OTP string as received from the client.
   * @returns The user ULID that was bound to the OTP at generation time.
   * @throws {InvalidOtpException} When no Redis entry exists for the given OTP
   *   (invalid, already used, or expired).
   */
  async verifyAndConsumeOtp(
    plainOtp: string,
    expectedUserId?: string,
  ): Promise<string> {
    if (!this.redisService.isConfigured) {
      throw new ServiceUnavailableException(
        'OTP verification is unavailable: Redis is not configured',
      );
    }

    const hashedOtp = hashString(plainOtp);
    const redisKey = `otp:${hashedOtp}`;

    const ctx = {};

    this.logger.debug('OTP verification started', { ...ctx, step: 'verify' });

    let userId: string | null = null;
    try {
      // Atomic single-use consumption eliminates GET-then-DEL TOCTOU races.
      userId = await this.redisService.getdel(redisKey);
    } catch (error) {
      this.logger.error('Failed to verify and consume OTP from Redis', {
        ...ctx,
        step: 'fetch_otp',
        err: serializeError(error),
      });
      throw error;
    }

    if (
      !userId ||
      (expectedUserId !== undefined && userId !== expectedUserId)
    ) {
      // Deliberately log no OTP value — the hashed key is safe; the plain value must never appear in logs
      this.logger.warn(
        'OTP verification failed: OTP invalid, expired, mismatched user, or already consumed',
        {
          ...ctx,
          step: 'verify',
        },
      );
      throw new InvalidOtpException();
    }

    const resolvedCtx = { userId };

    this.logger.debug('Consumed OTP', { ...resolvedCtx, step: 'consume' });

    this.emitAuditLog({
      actionType: AuditActionType.OTP_VERIFIED,
      userId: userId,
      metadata: {
        channel: 'instagram_dm',
      },
    });

    this.logger.event(LOG_EVENT.OTP_VERIFIED, {
      ...resolvedCtx,
    });

    return userId;
  }

  /**
   * Checks whether the user is within the OTP generation rate-limit window.
   *
   * @param userId - The user ID to check the rate-limit sentinel for.
   * @returns The Redis key used to set the rate-limit sentinel, so the caller
   *   can persist it after generating the OTP without a second lookup.
   * @throws {OtpRateLimitExceededException} When a rate-limit sentinel key exists for this user.
   */
  private async checkForRateLimits(userId: string) {
    const rateLimitKey = `rate_limit:otp:${userId}`;
    const ctx = { userId };

    let rateLimitExceeded: string | null = null;
    try {
      rateLimitExceeded = await this.redisService.get(rateLimitKey);
    } catch (error) {
      this.logger.error('Failed to check rate limit in Redis', {
        ...ctx,
        step: 'rate_limit_check',
        err: serializeError(error),
      });
      throw error;
    }

    if (rateLimitExceeded) {
      this.logger.warn('OTP rate limit exceeded', {
        ...ctx,
        step: 'rate_limit_check',
      });
      throw new OtpRateLimitExceededException();
    }
    return rateLimitKey;
  }
}
