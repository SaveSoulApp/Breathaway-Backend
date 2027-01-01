import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';

import { UserStatus } from '@prisma/client';

import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';
import { UserReportsService } from '@modules/user-reports/user-reports.service';

import { AdminUsersController } from '../admin-users.controller';
import { AdminUsersService } from '../admin-users.service';
import { AdminUsersQueryRequestDto } from '../dto';
import { AdminUserStatusFilter } from '../enums';

describe('AdminUsersController', () => {
  let controller: AdminUsersController;
  let adminUsersService: jest.Mocked<AdminUsersService>;
  let userReportsService: jest.Mocked<UserReportsService>;

  const mockLoggerService = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }),
  };

  beforeEach(async () => {
    const mockAdminUsersService = {
      findAll: jest.fn(),
    };
    const mockUserReportsService = {
      updateUserModerationStatus: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminUsersController],
      providers: [
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: AdminUsersService, useValue: mockAdminUsersService },
        { provide: UserReportsService, useValue: mockUserReportsService },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<AdminUsersController>(AdminUsersController);
    adminUsersService = module.get(AdminUsersService);
    userReportsService = module.get(UserReportsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('enforces AdminOidcAuthGuard and @SkipClientIdentity() at class level', () => {
    // Arrange & Act
    const guards = Reflect.getMetadata(GUARDS_METADATA, AdminUsersController);
    const skipClientIdentity = Reflect.getMetadata(
      SKIP_CLIENT_IDENTITY_META,
      AdminUsersController,
    );

    // Assert
    expect(guards).toContain(AdminOidcAuthGuard);
    expect(skipClientIdentity).toBe(true);
  });

  describe('findAll', () => {
    it('delegates query parameters to AdminUsersService.findAll', async () => {
      // Arrange
      const query: AdminUsersQueryRequestDto = {
        page: 2,
        limit: 50,
        status: AdminUserStatusFilter.ALL,
        phoneLast4: '3210',
      };
      const expectedResponse = {
        data: [
          {
            id: '01JQ8ZC5X9T7VBN3KDME4RGWFA',
            phoneNumber: '+919876543210',
            firstName: 'Aarav',
            lastName: 'Sharma',
            joinedAt: new Date('2026-10-01T10:00:00.000Z'),
            countryCode: 'IN',
            isDeleted: false,
            deletedAt: null,
          },
        ],
        meta: {
          page: 2,
          limit: 50,
          total: 51,
          totalPages: 2,
          hasNext: false,
          hasPrev: true,
        },
      };
      adminUsersService.findAll.mockResolvedValue(expectedResponse);

      // Act
      const result = await controller.findAll(query);

      // Assert
      expect(adminUsersService.findAll).toHaveBeenCalledWith(query);
      expect(result).toEqual(expectedResponse);
    });
  });

  describe('updateModerationStatus', () => {
    it('delegates moderation status updates to UserReportsService.updateUserModerationStatus', async () => {
      // Arrange
      const dto = {
        status: UserStatus.BANNED,
        statusReason: 'Repeated harassment',
      };
      const expected = {
        userId: '01JQ8ZC5X9T7VBN3KDME4RGWFA',
        status: UserStatus.BANNED,
        suspendedUntil: null,
        bannedAt: new Date('2026-12-30T18:00:00.000Z'),
        statusReason: 'Repeated harassment',
      };
      userReportsService.updateUserModerationStatus.mockResolvedValue(expected);

      // Act
      const result = await controller.updateModerationStatus(
        '01JQ8ZC5X9T7VBN3KDME4RGWFA',
        dto,
        { resolvedAdminUser: { id: 'admin-ulid-1' } } as never,
        'admin@breathaway.app',
      );

      // Assert
      expect(
        userReportsService.updateUserModerationStatus,
      ).toHaveBeenCalledWith('01JQ8ZC5X9T7VBN3KDME4RGWFA', dto, 'admin-ulid-1');
      expect(result).toEqual(expected);
    });
  });
});
