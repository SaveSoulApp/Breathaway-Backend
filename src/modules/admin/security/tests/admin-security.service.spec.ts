import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';

import { AdminSecurityService } from '../admin-security.service';
import { AdminTotpService } from '../admin-totp.service';
import {
  AdminEmailAlreadyExistsException,
  AdminSelfModificationForbiddenException,
} from '../application/exceptions';

describe('AdminSecurityService', () => {
  let service: AdminSecurityService;
  let prisma: {
    adminUser: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    adminTotpBackupCode: {
      count: jest.Mock;
      deleteMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let adminTotpService: {
    resolveActiveAdminUser: jest.Mock;
    getActiveStepUpInfo: jest.Mock;
  };

  const actor = {
    email: 'mohit@breathaway.app',
    sub: 'sub-1',
    name: 'Mohit',
  };

  beforeEach(async () => {
    prisma = {
      adminUser: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      adminTotpBackupCode: {
        count: jest.fn(),
        deleteMany: jest.fn(),
      },
      $transaction: jest.fn(async (cb: (tx: typeof prisma) => unknown) =>
        cb(prisma),
      ),
    };

    adminTotpService = {
      resolveActiveAdminUser: jest.fn(),
      getActiveStepUpInfo: jest.fn(),
    };

    const mockLogger = {
      forContext: jest.fn().mockReturnValue({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminSecurityService,
        { provide: LoggerService, useValue: mockLogger },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: ClsService,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
            isActive: jest.fn(() => false),
          },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: AdminTotpService, useValue: adminTotpService },
      ],
    }).compile();

    service = module.get(AdminSecurityService);
  });

  it('provisions a new admin user and blocks duplicate emails', async () => {
    prisma.adminUser.findUnique.mockResolvedValueOnce(null);
    prisma.adminUser.create.mockResolvedValue({
      id: 'adm_2',
      adminSub: null,
      email: 'alice@breathaway.app',
      displayName: 'Alice',
      isActive: true,
      totpEnabled: false,
      totpEnrolledAt: null,
      totpLastUsedAt: null,
      totpLockedUntil: null,
      addedByEmail: actor.email,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const created = await service.addAdminUser(
      { email: 'alice@breathaway.app', displayName: 'Alice' },
      actor.email,
    );
    expect(created.email).toBe('alice@breathaway.app');
    expect(created.totpEnabled).toBe(false);

    prisma.adminUser.findUnique.mockResolvedValueOnce({ id: 'adm_2' });
    await expect(
      service.addAdminUser({ email: 'alice@breathaway.app' }, actor.email),
    ).rejects.toThrow(AdminEmailAlreadyExistsException);
  });

  it('prevents an admin from disabling themselves', async () => {
    prisma.adminUser.findUnique.mockResolvedValue({
      id: 'adm_1',
      email: actor.email,
      adminSub: actor.sub,
      isActive: true,
    });

    await expect(
      service.updateAdminStatus('adm_1', { isActive: false }, actor),
    ).rejects.toThrow(AdminSelfModificationForbiddenException);
  });

  it('resets TOTP credentials and clears backup codes', async () => {
    prisma.adminUser.findUnique.mockResolvedValue({
      id: 'adm_2',
      email: 'alice@breathaway.app',
      totpEnabled: true,
    });
    prisma.adminUser.update.mockResolvedValue({
      id: 'adm_2',
      adminSub: 'sub-2',
      email: 'alice@breathaway.app',
      displayName: 'Alice',
      isActive: true,
      totpEnabled: false,
      totpEnrolledAt: null,
      totpLastUsedAt: null,
      totpLockedUntil: null,
      addedByEmail: actor.email,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const reset = await service.resetAdminTotp('adm_2', actor);
    expect(prisma.adminTotpBackupCode.deleteMany).toHaveBeenCalledWith({
      where: { adminUserId: 'adm_2' },
    });
    expect(reset.totpEnabled).toBe(false);
    expect(reset.backupCodesRemaining).toBe(0);
  });
});
