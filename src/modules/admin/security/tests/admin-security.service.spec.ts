import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';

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
  let eventEmitter: { emit: jest.Mock };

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

    eventEmitter = { emit: jest.fn() };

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
        { provide: AdminTotpService, useValue: adminTotpService },
      ],
    }).compile();

    service = module.get(AdminSecurityService);
  });

  it('provisions a new admin user, emits audit log, and maps duplicate/P2002 to AdminEmailAlreadyExistsException', async () => {
    prisma.adminUser.findUnique.mockResolvedValueOnce(null);
    prisma.adminUser.create.mockResolvedValueOnce({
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
      actor,
    );
    expect(created.email).toBe('alice@breathaway.app');
    expect(created.totpEnabled).toBe(false);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'audit.log',
      expect.objectContaining({
        actionType: AuditActionType.ADMIN_USER_PROVISIONED,
      }),
    );

    prisma.adminUser.findUnique.mockResolvedValueOnce(null);
    prisma.adminUser.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );
    await expect(
      service.addAdminUser({ email: 'alice@breathaway.app' }, actor),
    ).rejects.toThrow(AdminEmailAlreadyExistsException);
  });

  it('prevents an admin from disabling themselves and emits audit log on valid status change', async () => {
    prisma.adminUser.findUnique.mockResolvedValueOnce({
      id: 'adm_1',
      email: actor.email,
      adminSub: actor.sub,
      isActive: true,
    });

    await expect(
      service.updateAdminStatus('adm_1', { isActive: false }, actor),
    ).rejects.toThrow(AdminSelfModificationForbiddenException);

    prisma.adminUser.findUnique.mockResolvedValueOnce({
      id: 'adm_2',
      email: 'alice@breathaway.app',
      adminSub: 'sub-2',
      isActive: true,
    });
    prisma.adminUser.update.mockResolvedValueOnce({
      id: 'adm_2',
      email: 'alice@breathaway.app',
      adminSub: 'sub-2',
      displayName: 'Alice',
      isActive: false,
      totpEnabled: false,
      totpEnrolledAt: null,
      totpLastUsedAt: null,
      totpLockedUntil: null,
      addedByEmail: actor.email,
      createdAt: new Date(),
      updatedAt: new Date(),
      _count: { backupCodes: 0 },
    });

    await service.updateAdminStatus('adm_2', { isActive: false }, actor);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'audit.log',
      expect.objectContaining({
        actionType: AuditActionType.ADMIN_USER_STATUS_UPDATED,
      }),
    );
  });

  it('resets TOTP credentials, clears backup codes, and emits audit log', async () => {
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
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'audit.log',
      expect.objectContaining({
        actionType: AuditActionType.ADMIN_TOTP_RESET,
      }),
    );
  });
});
