import { UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ADMIN_TOTP_METADATA_KEY } from '@common/decorators';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { AdminSecurityController } from '../admin-security.controller';
import { AdminSecurityService } from '../admin-security.service';
import { AdminTotpService } from '../admin-totp.service';
import { VerifyTotpCodeRequestDto } from '../dto';

describe('AdminSecurityController', () => {
  let controller: AdminSecurityController;
  const reflector = new Reflector();

  const mockSecurityService = {
    getMySecurityStatus: jest.fn(),
    listAdminUsers: jest.fn(),
    addAdminUser: jest.fn(),
    updateAdminStatus: jest.fn(),
    resetAdminTotp: jest.fn(),
  };

  const mockTotpService = {
    startEnrollment: jest.fn(),
    confirmEnrollment: jest.fn(),
    regenerateBackupCodes: jest.fn(),
    createStepUpSession: jest.fn(),
    revokeStepUpSession: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminSecurityController],
      providers: [
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue({}) },
        },
        { provide: AdminSecurityService, useValue: mockSecurityService },
        { provide: AdminTotpService, useValue: mockTotpService },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(AdminSecurityController);
  });

  it('requires session TOTP on listAdmins and action TOTP on admin mutations', () => {
    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.listAdmins,
      ),
    ).toEqual({ mode: 'session' });

    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.addAdmin,
      ),
    ).toEqual({ mode: 'action' });

    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.updateAdminStatus,
      ),
    ).toEqual({ mode: 'action' });

    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.resetAdminTotp,
      ),
    ).toEqual({ mode: 'action' });

    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.regenerateBackupCodes,
      ),
    ).toEqual({ mode: 'action' });

    expect(
      reflector.get(
        ADMIN_TOTP_METADATA_KEY,
        AdminSecurityController.prototype.getMyStatus,
      ),
    ).toBeUndefined();
  });

  it('delegates getMyStatus with admin principal', async () => {
    mockSecurityService.getMySecurityStatus.mockResolvedValue({
      id: 'adm_1',
      totpEnabled: false,
    });

    const result = await controller.getMyStatus(
      {
        adminUser: {
          email: 'mohit@breathaway.app',
          sub: 'sub-1',
          emailHash: 'hash',
          name: 'Mohit',
        },
      } as any,
      undefined,
    );

    expect(result.id).toBe('adm_1');
    expect(mockSecurityService.getMySecurityStatus).toHaveBeenCalledWith(
      { email: 'mohit@breathaway.app', sub: 'sub-1', name: 'Mohit' },
      undefined,
    );
  });

  it('throws UnauthorizedException when adminUser is missing on request', async () => {
    await expect(controller.getMyStatus({} as any, undefined)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('allows backup codes containing whitespace in VerifyTotpCodeRequestDto', async () => {
    const dto = plainToInstance(VerifyTotpCodeRequestDto, {
      code: ' ABCD 2345 ',
    });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
    expect(dto.code).toBe('ABCD 2345');
  });
});
