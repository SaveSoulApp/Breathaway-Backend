import { createHash, randomBytes } from 'crypto';

import { Injectable, Optional } from '@nestjs/common';
import { AdminUser, Prisma } from '@prisma/client';
import { Request } from 'express';

import {
  ADMIN_STEPUP_HEADER,
  ADMIN_TOTP_HEADER,
  AdminTotpMetadata,
} from '@common/decorators';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { ContextualLogger, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { RedisService } from '@infrastructure/redis';

import {
  AdminStepUpRequiredException,
  AdminSubMismatchException,
  AdminTotpAlreadyEnrolledException,
  AdminTotpEnrollmentExpiredException,
  AdminTotpEnrollmentRequiredException,
  AdminTotpInvalidCodeException,
  AdminTotpLockedException,
  AdminTotpRequiredException,
  AdminUserDisabledException,
} from './application/exceptions';
import {
  AdminStepUpSessionResponseDto,
  TotpBackupCodesResponseDto,
  TotpEnrollmentStartResponseDto,
} from './dto';
import {
  BACKUP_CODE_COUNT,
  buildOtpAuthUri,
  generateBackupCodes,
  generateBase32Secret,
  normalizeBackupCode,
  verifyTotpCode,
} from './utils/totp.utils';

export interface AdminPrincipal {
  email: string;
  sub: string;
  name?: string;
}

interface PendingEnrollmentRecord {
  encryptedSecret: string;
  expiresAtMs: number;
}

interface StepUpSessionPayload {
  adminSub: string;
  email: string;
  enrolledAtIso: string | null;
  expiresAtMs: number;
}

const PENDING_ENROLLMENT_TTL_SECONDS = 600;
const STEPUP_SESSION_TTL_SECONDS = 900;
const MAX_FAILED_TOTP_ATTEMPTS = 5;
const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_ISSUER = 'BreathAway Admin';

@Injectable()
export class AdminTotpService {
  private readonly logger: ContextualLogger;
  private readonly fallbackPendingEnrollments = new Map<
    string,
    PendingEnrollmentRecord
  >();
  private readonly fallbackStepUpSessions = new Map<
    string,
    StepUpSessionPayload
  >();

  constructor(
    loggerService: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
    @Optional() private readonly redisService?: RedisService,
  ) {
    this.logger = loggerService.forContext(AdminTotpService.name);
  }

  /**
   * Resolves the caller's `AdminUser` row, enforcing `isActive` and `adminSub` binding.
   * Verified GCP IAM callers without a row yet are auto-provisioned as unenrolled (`totpEnabled: false`).
   */
  async resolveActiveAdminUser(
    principal: AdminPrincipal,
    options?: { autoCreate?: boolean },
  ): Promise<AdminUser> {
    const email = principal.email.trim().toLowerCase();
    const existingByEmail = await this.prisma.adminUser.findUnique({
      where: { email },
    });

    if (existingByEmail) {
      if (!existingByEmail.isActive) {
        throw new AdminUserDisabledException();
      }

      if (
        existingByEmail.adminSub &&
        existingByEmail.adminSub !== principal.sub
      ) {
        this.logger.warn('Admin OIDC sub mismatch for registered email', {
          step: 'resolve_admin_user',
          adminEmail: email,
        });
        throw new AdminSubMismatchException();
      }

      if (!existingByEmail.adminSub) {
        return this.prisma.adminUser.update({
          where: { id: existingByEmail.id },
          data: {
            adminSub: principal.sub,
            ...(principal.name && !existingByEmail.displayName
              ? { displayName: principal.name }
              : {}),
          },
        });
      }

      return existingByEmail;
    }

    const existingBySub = await this.prisma.adminUser.findUnique({
      where: { adminSub: principal.sub },
    });
    if (existingBySub) {
      if (!existingBySub.isActive) {
        throw new AdminUserDisabledException();
      }
      throw new AdminSubMismatchException(
        'Google account subject is already bound to a different administrator email.',
      );
    }

    if (options?.autoCreate === false) {
      throw new AdminUserDisabledException(
        'Administrator account is not provisioned.',
      );
    }

    try {
      return await this.prisma.adminUser.create({
        data: {
          email,
          adminSub: principal.sub,
          displayName: principal.name ?? null,
          isActive: true,
          totpEnabled: false,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const refetched = await this.prisma.adminUser.findUnique({
          where: { email },
        });
        if (refetched) {
          if (!refetched.isActive) {
            throw new AdminUserDisabledException();
          }
          return refetched;
        }
      }
      throw error;
    }
  }

  /**
   * For Tier 1 OIDC routes: if an `AdminUser` row already exists for this caller,
   * verifies `isActive === true` and binds/validates `adminSub` without forcing auto-create.
   */
  async ensureActiveIfProvisioned(principal: AdminPrincipal): Promise<void> {
    const email = principal.email.trim().toLowerCase();
    const existing = await this.prisma.adminUser.findUnique({
      where: { email },
    });

    if (!existing) {
      return;
    }

    if (!existing.isActive) {
      throw new AdminUserDisabledException();
    }

    if (existing.adminSub && existing.adminSub !== principal.sub) {
      throw new AdminSubMismatchException();
    }

    if (!existing.adminSub) {
      await this.prisma.adminUser.update({
        where: { id: existing.id },
        data: {
          adminSub: principal.sub,
          ...(principal.name && !existing.displayName
            ? { displayName: principal.name }
            : {}),
        },
      });
    }
  }

  /**
   * Enforces `@RequireAdminTotp` metadata on incoming admin requests after OIDC + IAM pass.
   */
  async enforceStepUp(
    request: Request,
    principal: AdminPrincipal,
    metadata: AdminTotpMetadata,
  ): Promise<void> {
    const adminUser = await this.resolveActiveAdminUser(principal, {
      autoCreate: true,
    });

    if (!adminUser.totpEnabled || !adminUser.totpSecretEncrypted) {
      throw new AdminTotpEnrollmentRequiredException();
    }

    this.assertNotLocked(adminUser);

    const stepUpToken = this.extractHeader(request, ADMIN_STEPUP_HEADER);
    const totpCode = this.extractHeader(request, ADMIN_TOTP_HEADER);

    if (metadata.mode === 'session' && stepUpToken) {
      const sessionValid = await this.validateStepUpToken(
        adminUser,
        stepUpToken,
      );
      if (sessionValid) {
        this.logger.info('Admin step-up session validated', {
          step: 'enforce_step_up',
          mode: metadata.mode,
          method: 'stepup_session',
          adminEmail: adminUser.email,
        });
        return;
      }
    }

    if (!totpCode) {
      throw metadata.mode === 'session'
        ? new AdminStepUpRequiredException()
        : new AdminTotpRequiredException();
    }

    const method = await this.verifyAndConsumeCode(adminUser, totpCode);
    this.logger.info('Admin TOTP verification succeeded', {
      step: 'enforce_step_up',
      mode: metadata.mode,
      method,
      adminEmail: adminUser.email,
    });
  }

  /**
   * Starts TOTP enrollment by generating an ephemeral Base32 secret stored encrypted in Redis.
   */
  async startEnrollment(
    principal: AdminPrincipal,
  ): Promise<TotpEnrollmentStartResponseDto> {
    const adminUser = await this.resolveActiveAdminUser(principal, {
      autoCreate: true,
    });

    if (adminUser.totpEnabled) {
      throw new AdminTotpAlreadyEnrolledException();
    }

    const secret = generateBase32Secret(20);
    const encryptedSecret = await this.identityCryptoService.encryptText(
      secret,
      CRYPTO_AAD.ADMIN_TOTP_SECRET,
    );

    const expiresAtMs = Date.now() + PENDING_ENROLLMENT_TTL_SECONDS * 1000;
    await this.savePendingEnrollment(principal.sub, {
      encryptedSecret,
      expiresAtMs,
    });

    return {
      otpauthUri: buildOtpAuthUri(TOTP_ISSUER, adminUser.email, secret),
      manualSecret: secret,
      issuer: TOTP_ISSUER,
      accountName: adminUser.email,
      expiresAt: new Date(expiresAtMs),
    };
  }

  /**
   * Verifies the initial 6-digit TOTP code, enables TOTP on `AdminUser`, and returns one-time backup codes.
   */
  async confirmEnrollment(
    principal: AdminPrincipal,
    rawCode: string,
  ): Promise<TotpBackupCodesResponseDto> {
    const adminUser = await this.resolveActiveAdminUser(principal, {
      autoCreate: true,
    });

    if (adminUser.totpEnabled) {
      throw new AdminTotpAlreadyEnrolledException();
    }

    const pending = await this.getPendingEnrollment(principal.sub);
    if (!pending || pending.expiresAtMs <= Date.now()) {
      await this.deletePendingEnrollment(principal.sub);
      throw new AdminTotpEnrollmentExpiredException();
    }

    const secret = await this.identityCryptoService.decryptText(
      pending.encryptedSecret,
      CRYPTO_AAD.ADMIN_TOTP_SECRET,
    );

    if (!secret) {
      throw new AdminTotpEnrollmentExpiredException();
    }

    const matchedStep = verifyTotpCode(secret, rawCode);
    if (matchedStep === null) {
      throw new AdminTotpInvalidCodeException(
        'Invalid authenticator code. Please check your device clock and try again.',
      );
    }

    const plaintextBackupCodes = generateBackupCodes(BACKUP_CODE_COUNT);
    const hashedCodes = await Promise.all(
      plaintextBackupCodes.map(async (code) =>
        Buffer.from(
          await this.identityCryptoService.computeHash(
            normalizeBackupCode(code),
          ),
        ),
      ),
    );

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id: adminUser.id },
        data: {
          totpEnabled: true,
          totpSecretEncrypted: pending.encryptedSecret,
          totpEnrolledAt: now,
          totpLastUsedTimeStep: matchedStep,
          totpLastUsedAt: now,
          totpFailedAttempts: 0,
          totpLockedUntil: null,
        },
      });

      await tx.adminTotpBackupCode.deleteMany({
        where: { adminUserId: adminUser.id },
      });

      await tx.adminTotpBackupCode.createMany({
        data: hashedCodes.map((codeHash) => ({
          adminUserId: adminUser.id,
          codeHash,
        })),
      });
    });

    await this.deletePendingEnrollment(principal.sub);

    this.logger.info('Admin TOTP enrollment completed', {
      step: 'confirm_enrollment',
      adminEmail: adminUser.email,
      adminSub: principal.sub,
    });

    return {
      backupCodes: plaintextBackupCodes,
      generatedAt: now,
    };
  }

  /**
   * Regenerates all recovery backup codes (requires fresh TOTP via controller `@RequireAdminTotp('action')`).
   */
  async regenerateBackupCodes(
    principal: AdminPrincipal,
  ): Promise<TotpBackupCodesResponseDto> {
    const adminUser = await this.resolveActiveAdminUser(principal, {
      autoCreate: false,
    });

    if (!adminUser.totpEnabled) {
      throw new AdminTotpEnrollmentRequiredException();
    }

    const plaintextBackupCodes = generateBackupCodes(BACKUP_CODE_COUNT);
    const hashedCodes = await Promise.all(
      plaintextBackupCodes.map(async (code) =>
        Buffer.from(
          await this.identityCryptoService.computeHash(
            normalizeBackupCode(code),
          ),
        ),
      ),
    );

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.adminTotpBackupCode.deleteMany({
        where: { adminUserId: adminUser.id },
      });
      await tx.adminTotpBackupCode.createMany({
        data: hashedCodes.map((codeHash) => ({
          adminUserId: adminUser.id,
          codeHash,
        })),
      });
    });

    this.logger.info('Admin regenerated TOTP backup codes', {
      step: 'regenerate_backup_codes',
      adminEmail: adminUser.email,
    });

    return {
      backupCodes: plaintextBackupCodes,
      generatedAt: now,
    };
  }

  /**
   * Verifies TOTP / backup code and issues a 15-minute step-up session token for Tier 2 routes.
   */
  async createStepUpSession(
    principal: AdminPrincipal,
    rawCode: string,
  ): Promise<AdminStepUpSessionResponseDto> {
    const adminUser = await this.resolveActiveAdminUser(principal, {
      autoCreate: true,
    });

    if (!adminUser.totpEnabled || !adminUser.totpSecretEncrypted) {
      throw new AdminTotpEnrollmentRequiredException();
    }

    this.assertNotLocked(adminUser);

    const method = await this.verifyAndConsumeCode(adminUser, rawCode);

    const stepUpToken = randomBytes(32).toString('base64url');
    const tokenHash = this.hashStepUpToken(stepUpToken);
    const expiresAtMs = Date.now() + STEPUP_SESSION_TTL_SECONDS * 1000;

    const payload: StepUpSessionPayload = {
      adminSub: principal.sub,
      email: adminUser.email,
      enrolledAtIso: adminUser.totpEnrolledAt?.toISOString() ?? null,
      expiresAtMs,
    };

    await this.saveStepUpSession(tokenHash, payload);

    this.logger.info('Admin step-up session created', {
      step: 'create_step_up_session',
      method,
      adminEmail: adminUser.email,
      ttlSeconds: STEPUP_SESSION_TTL_SECONDS,
    });

    return {
      stepUpToken,
      expiresAt: new Date(expiresAtMs),
      ttlSeconds: STEPUP_SESSION_TTL_SECONDS,
    };
  }

  /**
   * Checks whether a supplied step-up token is currently active for the caller.
   */
  async getActiveStepUpInfo(
    principal: AdminPrincipal,
    stepUpToken?: string,
  ): Promise<{ active: boolean; expiresAt: Date | null }> {
    if (!stepUpToken) {
      return { active: false, expiresAt: null };
    }

    const adminUser = await this.prisma.adminUser.findUnique({
      where: { email: principal.email.trim().toLowerCase() },
    });

    if (!adminUser || !adminUser.isActive || !adminUser.totpEnabled) {
      return { active: false, expiresAt: null };
    }

    const tokenHash = this.hashStepUpToken(stepUpToken);
    const payload = await this.getStepUpSession(tokenHash);
    if (!this.isMatchingStepUpPayload(adminUser, payload)) {
      return { active: false, expiresAt: null };
    }

    return {
      active: true,
      expiresAt: new Date(payload.expiresAtMs),
    };
  }

  /**
   * Revokes an active step-up session token.
   */
  async revokeStepUpSession(
    principal: AdminPrincipal,
    stepUpToken?: string,
  ): Promise<void> {
    if (!stepUpToken) {
      return;
    }

    const tokenHash = this.hashStepUpToken(stepUpToken);
    const payload = await this.getStepUpSession(tokenHash);
    if (payload && payload.adminSub === principal.sub) {
      await this.deleteStepUpSession(tokenHash);
    }
  }

  /**
   * Verifies a 6-digit TOTP or 8-character recovery backup code and consumes it atomically.
   */
  private async verifyAndConsumeCode(
    adminUser: AdminUser,
    rawCode: string,
  ): Promise<'totp' | 'backup_code'> {
    const trimmed = rawCode.trim();
    const now = new Date();

    if (/^\d{6}$/.test(trimmed)) {
      if (!adminUser.totpSecretEncrypted) {
        throw new AdminTotpEnrollmentRequiredException();
      }

      const secret = await this.identityCryptoService.decryptText(
        adminUser.totpSecretEncrypted,
        CRYPTO_AAD.ADMIN_TOTP_SECRET,
      );
      if (!secret) {
        throw new AdminTotpEnrollmentRequiredException();
      }
      const matchedStep = verifyTotpCode(secret, trimmed, now.getTime());

      if (matchedStep !== null) {
        if (
          adminUser.totpLastUsedTimeStep !== null &&
          matchedStep <= adminUser.totpLastUsedTimeStep
        ) {
          throw new AdminTotpInvalidCodeException(
            'TOTP code has already been used. Wait for the next 30-second code.',
          );
        }

        const updated = await this.prisma.adminUser.updateMany({
          where: {
            id: adminUser.id,
            isActive: true,
            OR: [
              { totpLastUsedTimeStep: null },
              { totpLastUsedTimeStep: { lt: matchedStep } },
            ],
          },
          data: {
            totpLastUsedTimeStep: matchedStep,
            totpLastUsedAt: now,
            totpFailedAttempts: 0,
            totpLockedUntil: null,
          },
        });

        if (updated.count === 0) {
          throw new AdminTotpInvalidCodeException(
            'TOTP code has already been used. Wait for the next 30-second code.',
          );
        }

        return 'totp';
      }
    } else {
      const normalizedBackup = normalizeBackupCode(trimmed);
      if (/^[A-Z2-9]{8}$/.test(normalizedBackup)) {
        const codeHash = Buffer.from(
          await this.identityCryptoService.computeHash(normalizedBackup),
        );

        const consumed = await this.prisma.$transaction(async (tx) => {
          const result = await tx.adminTotpBackupCode.updateMany({
            where: {
              adminUserId: adminUser.id,
              codeHash,
              usedAt: null,
            },
            data: { usedAt: now },
          });

          if (result.count > 0) {
            await tx.adminUser.update({
              where: { id: adminUser.id },
              data: {
                totpLastUsedAt: now,
                totpFailedAttempts: 0,
                totpLockedUntil: null,
              },
            });
          }

          return result.count;
        });

        if (consumed > 0) {
          return 'backup_code';
        }
      }
    }

    await this.recordFailedAttempt(adminUser);
    throw new AdminTotpInvalidCodeException();
  }

  private async recordFailedAttempt(adminUser: AdminUser): Promise<void> {
    const nextAttempts = adminUser.totpFailedAttempts + 1;
    const shouldLock = nextAttempts >= MAX_FAILED_TOTP_ATTEMPTS;
    const lockedUntil = shouldLock
      ? new Date(Date.now() + TOTP_LOCKOUT_MS)
      : null;

    await this.prisma.adminUser.update({
      where: { id: adminUser.id },
      data: {
        totpFailedAttempts: nextAttempts,
        ...(lockedUntil ? { totpLockedUntil: lockedUntil } : {}),
      },
    });

    this.logger.warn('Admin TOTP verification failed', {
      step: 'verify_totp',
      adminEmail: adminUser.email,
      failedAttempts: nextAttempts,
      locked: shouldLock,
    });

    if (shouldLock) {
      throw new AdminTotpLockedException();
    }
  }

  private assertNotLocked(adminUser: AdminUser): void {
    if (
      adminUser.totpLockedUntil &&
      adminUser.totpLockedUntil.getTime() > Date.now()
    ) {
      throw new AdminTotpLockedException();
    }
  }

  private async validateStepUpToken(
    adminUser: AdminUser,
    stepUpToken: string,
  ): Promise<boolean> {
    const tokenHash = this.hashStepUpToken(stepUpToken);
    const payload = await this.getStepUpSession(tokenHash);
    return this.isMatchingStepUpPayload(adminUser, payload);
  }

  private isMatchingStepUpPayload(
    adminUser: AdminUser,
    payload: StepUpSessionPayload | null,
  ): payload is StepUpSessionPayload {
    if (!payload) return false;
    if (payload.expiresAtMs <= Date.now()) return false;
    if (!adminUser.adminSub || payload.adminSub !== adminUser.adminSub) {
      return false;
    }
    const currentEnrolledAtIso =
      adminUser.totpEnrolledAt?.toISOString() ?? null;
    return payload.enrolledAtIso === currentEnrolledAtIso;
  }

  private extractHeader(
    request: Request,
    headerName: string,
  ): string | undefined {
    const value = request.headers[headerName.toLowerCase()];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (Array.isArray(value) && value.length > 0) {
      const trimmed = value[0]?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : undefined;
    }
    return undefined;
  }

  private hashStepUpToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private buildPendingEnrollmentKey(adminSub: string): string {
    return `admin:totp:pending:${adminSub}`;
  }

  private buildStepUpKey(tokenHash: string): string {
    return `admin:stepup:${tokenHash}`;
  }

  private async savePendingEnrollment(
    adminSub: string,
    record: PendingEnrollmentRecord,
  ): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.set(
        this.buildPendingEnrollmentKey(adminSub),
        JSON.stringify(record),
        { ttlSeconds: PENDING_ENROLLMENT_TTL_SECONDS },
      );
      return;
    }
    this.fallbackPendingEnrollments.set(adminSub, record);
  }

  private async getPendingEnrollment(
    adminSub: string,
  ): Promise<PendingEnrollmentRecord | null> {
    if (this.redisService?.isConfigured) {
      const raw = await this.redisService.get(
        this.buildPendingEnrollmentKey(adminSub),
      );
      if (!raw) return null;
      return JSON.parse(raw) as PendingEnrollmentRecord;
    }
    return this.fallbackPendingEnrollments.get(adminSub) ?? null;
  }

  private async deletePendingEnrollment(adminSub: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.del(this.buildPendingEnrollmentKey(adminSub));
      return;
    }
    this.fallbackPendingEnrollments.delete(adminSub);
  }

  private async saveStepUpSession(
    tokenHash: string,
    payload: StepUpSessionPayload,
  ): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.set(
        this.buildStepUpKey(tokenHash),
        JSON.stringify(payload),
        { ttlSeconds: STEPUP_SESSION_TTL_SECONDS },
      );
      return;
    }
    this.fallbackStepUpSessions.set(tokenHash, payload);
  }

  private async getStepUpSession(
    tokenHash: string,
  ): Promise<StepUpSessionPayload | null> {
    if (this.redisService?.isConfigured) {
      const raw = await this.redisService.get(this.buildStepUpKey(tokenHash));
      if (!raw) return null;
      return JSON.parse(raw) as StepUpSessionPayload;
    }
    const local = this.fallbackStepUpSessions.get(tokenHash) ?? null;
    if (local && local.expiresAtMs <= Date.now()) {
      this.fallbackStepUpSessions.delete(tokenHash);
      return null;
    }
    return local;
  }

  private async deleteStepUpSession(tokenHash: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      await this.redisService.del(this.buildStepUpKey(tokenHash));
      return;
    }
    this.fallbackStepUpSessions.delete(tokenHash);
  }
}
