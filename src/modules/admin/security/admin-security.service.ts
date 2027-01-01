import { Injectable } from '@nestjs/common';
import { AdminUser, Prisma } from '@prisma/client';

import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';

import { AdminPrincipal, AdminTotpService } from './admin-totp.service';
import {
  AdminEmailAlreadyExistsException,
  AdminSecurityTargetNotFoundException,
  AdminSelfModificationForbiddenException,
} from './application/exceptions';
import {
  AdminSecurityStatusResponseDto,
  AdminUserSecurityResponseDto,
  CreateAdminUserRequestDto,
  UpdateAdminStatusRequestDto,
} from './dto';

@Injectable()
export class AdminSecurityService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly adminTotpService: AdminTotpService,
  ) {
    super(logger);
  }

  async getMySecurityStatus(
    principal: AdminPrincipal,
    stepUpToken?: string,
  ): Promise<AdminSecurityStatusResponseDto> {
    const adminUser = await this.adminTotpService.resolveActiveAdminUser(
      principal,
      { autoCreate: true },
    );

    const [backupCodesRemaining, stepUpInfo] = await Promise.all([
      this.prisma.adminTotpBackupCode.count({
        where: { adminUserId: adminUser.id, usedAt: null },
      }),
      this.adminTotpService.getActiveStepUpInfo(adminUser, stepUpToken),
    ]);

    return {
      id: adminUser.id,
      email: adminUser.email,
      adminSub: adminUser.adminSub,
      displayName: adminUser.displayName,
      isActive: adminUser.isActive,
      totpEnabled: adminUser.totpEnabled,
      totpEnrolledAt: adminUser.totpEnrolledAt,
      totpLastUsedAt: adminUser.totpLastUsedAt,
      backupCodesRemaining,
      hasActiveStepUpSession: stepUpInfo.active,
      stepUpExpiresAt: stepUpInfo.expiresAt,
    };
  }

  async listAdminUsers(): Promise<AdminUserSecurityResponseDto[]> {
    const admins = await this.prisma.adminUser.findMany({
      orderBy: [{ createdAt: 'asc' }],
      include: {
        _count: {
          select: {
            backupCodes: {
              where: { usedAt: null },
            },
          },
        },
      },
    });

    return admins.map((admin) =>
      this.toAdminUserSecurityDto(admin, admin._count.backupCodes),
    );
  }

  async addAdminUser(
    dto: CreateAdminUserRequestDto,
    actor: AdminPrincipal,
  ): Promise<AdminUserSecurityResponseDto> {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const actorEmail = actor.email.trim().toLowerCase();
    const existing = await this.prisma.adminUser.findUnique({
      where: { email: normalizedEmail },
    });

    if (existing) {
      throw new AdminEmailAlreadyExistsException();
    }

    let created: AdminUser;
    try {
      created = await this.prisma.adminUser.create({
        data: {
          email: normalizedEmail,
          displayName: dto.displayName ?? null,
          isActive: true,
          totpEnabled: false,
          addedByEmail: actorEmail,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new AdminEmailAlreadyExistsException();
      }
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_USER_PROVISIONED,
      userId: actor.sub,
      resourceId: created.id,
      actorType: AuditActorType.ADMIN,
      actorId: actor.sub,
      metadata: {
        targetEmail: created.email,
        displayName: created.displayName,
      },
    });

    this.logger.info('Provisioned new admin user record', {
      step: 'add_admin_user',
      targetEmail: created.email,
      actorEmail,
    });

    return this.toAdminUserSecurityDto(created, 0);
  }

  async updateAdminStatus(
    id: string,
    dto: UpdateAdminStatusRequestDto,
    actor: AdminPrincipal,
  ): Promise<AdminUserSecurityResponseDto> {
    const target = await this.prisma.adminUser.findUnique({
      where: { id },
    });

    if (!target) {
      throw new AdminSecurityTargetNotFoundException();
    }

    if (
      !dto.isActive &&
      (target.email === actor.email.toLowerCase() ||
        target.adminSub === actor.sub)
    ) {
      throw new AdminSelfModificationForbiddenException();
    }

    const updated = await this.prisma.adminUser.update({
      where: { id },
      data: { isActive: dto.isActive },
      include: {
        _count: {
          select: {
            backupCodes: {
              where: { usedAt: null },
            },
          },
        },
      },
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_USER_STATUS_UPDATED,
      userId: actor.sub,
      resourceId: updated.id,
      actorType: AuditActorType.ADMIN,
      actorId: actor.sub,
      metadata: {
        targetEmail: updated.email,
        previousIsActive: target.isActive,
        isActive: updated.isActive,
      },
    });

    this.logger.info('Updated admin user active status', {
      step: 'update_admin_status',
      targetEmail: updated.email,
      isActive: updated.isActive,
      actorEmail: actor.email,
    });

    return this.toAdminUserSecurityDto(updated, updated._count.backupCodes);
  }

  async resetAdminTotp(
    id: string,
    actor: AdminPrincipal,
  ): Promise<AdminUserSecurityResponseDto> {
    const target = await this.prisma.adminUser.findUnique({
      where: { id },
    });

    if (!target) {
      throw new AdminSecurityTargetNotFoundException();
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.adminTotpBackupCode.deleteMany({
        where: { adminUserId: id },
      });

      return tx.adminUser.update({
        where: { id },
        data: {
          totpEnabled: false,
          totpSecretEncrypted: null,
          totpEnrolledAt: null,
          totpLastUsedTimeStep: null,
          totpLastUsedAt: null,
          totpFailedAttempts: 0,
          totpLockedUntil: null,
        },
      });
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_TOTP_RESET,
      userId: actor.sub,
      resourceId: updated.id,
      actorType: AuditActorType.ADMIN,
      actorId: actor.sub,
      metadata: { targetEmail: updated.email },
    });

    this.logger.warn('Reset admin TOTP credentials', {
      step: 'reset_admin_totp',
      targetEmail: updated.email,
      actorEmail: actor.email,
    });

    return this.toAdminUserSecurityDto(updated, 0);
  }

  private toAdminUserSecurityDto(
    admin: AdminUser,
    backupCodesRemaining: number,
  ): AdminUserSecurityResponseDto {
    return {
      id: admin.id,
      adminSub: admin.adminSub,
      email: admin.email,
      displayName: admin.displayName,
      isActive: admin.isActive,
      totpEnabled: admin.totpEnabled,
      totpEnrolledAt: admin.totpEnrolledAt,
      totpLastUsedAt: admin.totpLastUsedAt,
      backupCodesRemaining,
      totpLockedUntil: admin.totpLockedUntil,
      addedByEmail: admin.addedByEmail,
      createdAt: admin.createdAt,
      updatedAt: admin.updatedAt,
    };
  }
}
