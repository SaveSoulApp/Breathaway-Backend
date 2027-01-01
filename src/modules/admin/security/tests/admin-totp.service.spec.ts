import { createHash } from 'crypto';

import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { ClsService } from 'nestjs-cls';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { RedisService } from '@infrastructure/redis';
import { AuditActionType } from '@modules/audit/dto';

import { AdminStepUpStoreService } from '../admin-step-up-store.service';
import { AdminTotpService } from '../admin-totp.service';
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
} from '../application/exceptions';
import { generateTotpCode } from '../utils/totp.utils';

describe('AdminTotpService', () => {
  let service: AdminTotpService;
  let prisma: {
    adminUser: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    adminTotpBackupCode: {
      deleteMany: jest.Mock;
      createMany: jest.Mock;
      updateMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let identityCrypto: {
    encryptText: jest.Mock;
    decryptText: jest.Mock;
    computeHash: jest.Mock;
  };
  let redisStore: Map<string, string>;
  let redisService: {
    isConfigured: boolean;
    get: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
  };
  let eventEmitter: { emit: jest.Mock };
  let configGet: jest.Mock;

  const principal = {
    email: 'admin@breathaway.app',
    sub: 'google-sub-123',
    name: 'Admin',
  };

  beforeEach(async () => {
    redisStore = new Map();
    redisService = {
      isConfigured: true,
      get: jest.fn((key: string) =>
        Promise.resolve(redisStore.get(key) ?? null),
      ),
      set: jest.fn((key: string, val: string) => {
        redisStore.set(key, val);
        return Promise.resolve('OK');
      }),
      del: jest.fn((key: string) => {
        redisStore.delete(key);
        return Promise.resolve(1);
      }),
    };

    prisma = {
      adminUser: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      adminTotpBackupCode: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (cb: (tx: typeof prisma) => unknown) =>
        cb(prisma),
      ),
    };

    identityCrypto = {
      encryptText: jest.fn((plain: string) =>
        Promise.resolve(`enc:v1:test:${plain}`),
      ),
      decryptText: jest.fn((cipher: string) =>
        Promise.resolve(cipher.replace('enc:v1:test:', '')),
      ),
      computeHash: jest.fn((val: string) =>
        Promise.resolve(createHash('sha256').update(val).digest()),
      ),
    };

    eventEmitter = { emit: jest.fn() };
    configGet = jest.fn();

    const mockLogger = {
      forContext: jest.fn().mockReturnValue({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminStepUpStoreService,
        AdminTotpService,
        { provide: LoggerService, useValue: mockLogger },
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: ClsService,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
            isActive: jest.fn(() => false),
          },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: IdentityCryptoService, useValue: identityCrypto },
        { provide: RedisService, useValue: redisService },
      ],
    }).compile();

    service = module.get(AdminTotpService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('resolveActiveAdminUser', () => {
    it('auto-provisions an unenrolled AdminUser for a verified GCP IAM caller', async () => {
      prisma.adminUser.findUnique.mockResolvedValue(null);
      prisma.adminUser.create.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });

      const user = await service.resolveActiveAdminUser(principal);
      expect(user.id).toBe('adm_1');
      expect(prisma.adminUser.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          email: principal.email,
          adminSub: principal.sub,
          isActive: true,
          totpEnabled: false,
        }),
      });
    });

    it('binds adminSub on first login and maps P2002 collision to AdminSubMismatchException', async () => {
      prisma.adminUser.findUnique.mockResolvedValueOnce({
        id: 'adm_1',
        email: principal.email,
        adminSub: null,
        displayName: null,
        isActive: true,
        totpEnabled: false,
      });
      prisma.adminUser.update.mockResolvedValueOnce({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });

      const user = await service.resolveActiveAdminUser(principal);
      expect(user.adminSub).toBe(principal.sub);

      prisma.adminUser.findUnique.mockResolvedValueOnce({
        id: 'adm_1',
        email: principal.email,
        adminSub: null,
        displayName: null,
        isActive: true,
        totpEnabled: false,
      });
      prisma.adminUser.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique', {
          code: 'P2002',
          clientVersion: '7.8.0',
        }),
      );

      await expect(service.resolveActiveAdminUser(principal)).rejects.toThrow(
        AdminSubMismatchException,
      );
    });

    it('rejects disabled admin users and mismatched adminSub', async () => {
      prisma.adminUser.findUnique.mockResolvedValueOnce({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: false,
      });
      await expect(service.resolveActiveAdminUser(principal)).rejects.toThrow(
        AdminUserDisabledException,
      );

      prisma.adminUser.findUnique.mockResolvedValueOnce({
        id: 'adm_1',
        email: principal.email,
        adminSub: 'different-sub',
        isActive: true,
      });
      await expect(service.resolveActiveAdminUser(principal)).rejects.toThrow(
        AdminSubMismatchException,
      );
    });
  });

  describe('enrollment flow', () => {
    it('starts enrollment, confirms valid TOTP atomically, stores 8 backup codes, and emits audit log', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });
      prisma.adminUser.updateMany.mockResolvedValue({ count: 1 });

      const start = await service.startEnrollment(principal);
      expect(start.manualSecret).toMatch(/^[A-Z2-7]{32}$/);
      expect(start.issuer).toBe('Breathaway Admin-dev');
      expect(start.otpauthUri).toContain('Breathaway%20Admin-dev');
      expect(start.otpauthUri).toContain(start.manualSecret);

      const currentStep = Math.floor(Date.now() / 1000 / 30);
      const validCode = generateTotpCode(start.manualSecret, currentStep);

      const confirm = await service.confirmEnrollment(principal, validCode);
      expect(confirm.backupCodes).toHaveLength(8);
      expect(prisma.adminUser.updateMany).toHaveBeenCalledWith({
        where: { id: 'adm_1', totpEnabled: false },
        data: expect.objectContaining({
          totpEnabled: true,
          totpSecretEncrypted: `enc:v1:test:${start.manualSecret}`,
          totpLastUsedTimeStep: BigInt(currentStep),
        }),
      });
      expect(prisma.adminTotpBackupCode.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({ adminUserId: 'adm_1' }),
        ]),
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: AuditActionType.ADMIN_TOTP_ENROLLED,
        }),
      );
    });

    it('uses plain Breathaway Admin issuer in production and -dev suffix in development', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });

      configGet.mockImplementation((key: string) =>
        key === 'NODE_ENV' ? 'development' : undefined,
      );
      const devStart = await service.startEnrollment(principal);
      expect(devStart.issuer).toBe('Breathaway Admin-dev');
      expect(devStart.otpauthUri).toContain(
        'otpauth://totp/Breathaway%20Admin-dev:',
      );
      expect(devStart.otpauthUri).toContain('issuer=Breathaway%20Admin-dev');

      configGet.mockImplementation((key: string) =>
        key === 'NODE_ENV' ? 'production' : undefined,
      );
      const prodStart = await service.startEnrollment(principal);
      expect(prodStart.issuer).toBe('Breathaway Admin');
      expect(prodStart.otpauthUri).toContain(
        'otpauth://totp/Breathaway%20Admin:',
      );
      expect(prodStart.otpauthUri).toContain('issuer=Breathaway%20Admin&');
    });

    it('rejects concurrent confirmEnrollment race when updateMany claims 0 rows', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });
      prisma.adminUser.updateMany.mockResolvedValue({ count: 0 });

      const start = await service.startEnrollment(principal);
      const validCode = generateTotpCode(
        start.manualSecret,
        Math.floor(Date.now() / 1000 / 30),
      );

      await expect(
        service.confirmEnrollment(principal, validCode),
      ).rejects.toThrow(AdminTotpAlreadyEnrolledException);
    });

    it('deletes pending secret after 5 failed enrollment codes or null decrypt', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });

      await service.startEnrollment(principal);
      for (let i = 0; i < 4; i++) {
        await expect(
          service.confirmEnrollment(principal, '000000'),
        ).rejects.toThrow(AdminTotpInvalidCodeException);
      }
      await expect(
        service.confirmEnrollment(principal, '000000'),
      ).rejects.toThrow(AdminTotpEnrollmentExpiredException);

      // Corrupted decrypt deletes key cleanly
      await service.startEnrollment(principal);
      identityCrypto.decryptText.mockResolvedValueOnce(null);
      await expect(
        service.confirmEnrollment(principal, '123456'),
      ).rejects.toThrow(AdminTotpEnrollmentExpiredException);
      expect(redisStore.size).toBe(0);
    });

    it('rejects enrollment if already enrolled or expired', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: true,
      });

      await expect(service.startEnrollment(principal)).rejects.toThrow(
        AdminTotpAlreadyEnrolledException,
      );

      prisma.adminUser.findUnique.mockResolvedValue({
        id: 'adm_1',
        email: principal.email,
        adminSub: principal.sub,
        isActive: true,
        totpEnabled: false,
      });
      await expect(
        service.confirmEnrollment(principal, '123456'),
      ).rejects.toThrow(AdminTotpEnrollmentExpiredException);
    });
  });

  describe('enforceStepUp', () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const enrolledAt = new Date('2026-12-28T10:00:00.000Z');

    const baseEnrolledAdmin = () => ({
      id: 'adm_1',
      email: principal.email,
      adminSub: principal.sub,
      isActive: true,
      totpEnabled: true,
      totpSecretEncrypted: `enc:v1:test:${secret}`,
      totpEnrolledAt: enrolledAt,
      totpLastUsedTimeStep: null as bigint | null,
      totpLastUsedAt: null as Date | null,
      totpFailedAttempts: 0,
      totpLockedUntil: null as Date | null,
    });

    it('throws AdminTotpEnrollmentRequiredException when TOTP is not enrolled', async () => {
      prisma.adminUser.findUnique.mockResolvedValue({
        ...baseEnrolledAdmin(),
        totpEnabled: false,
        totpSecretEncrypted: null,
      });

      await expect(
        service.enforceStepUp({ headers: {} } as Request, principal, {
          mode: 'action',
        }),
      ).rejects.toThrow(AdminTotpEnrollmentRequiredException);
    });

    it('requires fresh x-admin-totp on action mode and records failure on replay', async () => {
      const currentStep = Math.floor(Date.now() / 1000 / 30);
      const code = generateTotpCode(secret, currentStep);

      prisma.adminUser.findUnique.mockResolvedValue(baseEnrolledAdmin());
      prisma.adminUser.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.enforceStepUp({ headers: {} } as Request, principal, {
          mode: 'action',
        }),
      ).rejects.toThrow(AdminTotpRequiredException);

      await expect(
        service.enforceStepUp(
          { headers: { 'x-admin-totp': code } } as unknown as Request,
          principal,
          { mode: 'action' },
        ),
      ).resolves.toBeUndefined();

      // Replay within same time step fails and increments failure counter
      prisma.adminUser.findUnique.mockResolvedValue({
        ...baseEnrolledAdmin(),
        totpLastUsedTimeStep: BigInt(currentStep),
      });
      prisma.adminUser.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.adminUser.update.mockResolvedValueOnce({ totpFailedAttempts: 1 });

      await expect(
        service.enforceStepUp(
          { headers: { 'x-admin-totp': code } } as unknown as Request,
          principal,
          { mode: 'action' },
        ),
      ).rejects.toThrow(AdminTotpInvalidCodeException);
      expect(prisma.adminUser.update).toHaveBeenCalledWith({
        where: { id: 'adm_1' },
        data: { totpFailedAttempts: { increment: 1 } },
        select: { totpFailedAttempts: true },
      });
    });

    it('accepts step-up session token on session mode but rejects it on action mode', async () => {
      const currentStep = Math.floor(Date.now() / 1000 / 30);
      const code = generateTotpCode(secret, currentStep);
      prisma.adminUser.findUnique.mockResolvedValue(baseEnrolledAdmin());
      prisma.adminUser.updateMany.mockResolvedValue({ count: 1 });

      const session = await service.createStepUpSession(principal, code);
      expect(session.stepUpToken).toBeTruthy();
      expect(session.ttlSeconds).toBe(900);

      await expect(
        service.enforceStepUp(
          {
            headers: { 'x-admin-stepup-token': session.stepUpToken },
          } as unknown as Request,
          principal,
          { mode: 'session' },
        ),
      ).resolves.toBeUndefined();

      await expect(
        service.enforceStepUp(
          {
            headers: { 'x-admin-stepup-token': session.stepUpToken },
          } as unknown as Request,
          principal,
          { mode: 'action' },
        ),
      ).rejects.toThrow(AdminTotpRequiredException);

      await expect(
        service.enforceStepUp({ headers: {} } as Request, principal, {
          mode: 'session',
        }),
      ).rejects.toThrow(AdminStepUpRequiredException);
    });

    it('resets failed attempts to 1 after lockout cooldown expires and locks on 5th atomic failure', async () => {
      // Post-cooldown retry resets totpFailedAttempts to 1 instead of immediate re-lock
      prisma.adminUser.findUnique.mockResolvedValue({
        ...baseEnrolledAdmin(),
        totpFailedAttempts: 5,
        totpLockedUntil: new Date(Date.now() - 1000),
      });
      prisma.adminTotpBackupCode.updateMany.mockResolvedValue({ count: 0 });
      prisma.adminUser.updateMany.mockResolvedValueOnce({ count: 1 });

      await expect(
        service.enforceStepUp(
          { headers: { 'x-admin-totp': '000000' } } as unknown as Request,
          principal,
          { mode: 'action' },
        ),
      ).rejects.toThrow(AdminTotpInvalidCodeException);

      // 5th atomic increment triggers lockout
      prisma.adminUser.findUnique.mockResolvedValue({
        ...baseEnrolledAdmin(),
        totpFailedAttempts: 4,
        totpLockedUntil: null,
      });
      prisma.adminUser.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.adminUser.update.mockResolvedValueOnce({ totpFailedAttempts: 5 });
      prisma.adminUser.update.mockResolvedValueOnce({ id: 'adm_1' });

      await expect(
        service.enforceStepUp(
          { headers: { 'x-admin-totp': '000000' } } as unknown as Request,
          principal,
          { mode: 'action' },
        ),
      ).rejects.toThrow(AdminTotpLockedException);
    });
  });
});
