import { InternalServerErrorException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { IdentityType, LikeStatus, UserProfile } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { JwtAuthCacheService } from '@modules/auth/services/jwt-auth-cache.service';

import {
  ProfileAlreadyExistsException,
  ProfileNotFoundException,
} from '../application/exceptions';
import {
  CreateProfileRequestDto,
  PatchProfileRequestDto,
  UpdateProfileRequestDto,
} from '../dto';
import { ProfilesService } from '../profiles.service';

describe('ProfilesService', () => {
  let service: ProfilesService;
  let prisma: MockPrismaService;
  let eventEmitter: { emit: jest.Mock };
  let loggerServiceMock: jest.Mocked<LoggerService>;
  let identityCryptoServiceMock: jest.Mocked<IdentityCryptoService>;
  let jwtAuthCacheServiceMock: {
    revokeAllBefore: jest.Mock;
    revokeUser: jest.Mock;
  };

  const userId = 'user-id-123';
  const profileId = 'profile-id-123';

  const rawDbProfile: UserProfile = {
    id: profileId,
    userId,
    firstName: 'enc:v1:test-key:iv:tag:wrapped:John',
    lastName: 'enc:v1:test-key:iv:tag:wrapped:Doe',
    gender: null,
    dateOfBirth: DateUtil.parse('1990-01-01'),
    createdAt: DateUtil.now(),
    updatedAt: DateUtil.now(),
  };

  const expectedDecryptedProfile: UserProfile = {
    id: profileId,
    userId,
    firstName: 'John',
    lastName: 'Doe',
    gender: null,
    dateOfBirth: DateUtil.parse('1990-01-01'),
    createdAt: rawDbProfile.createdAt,
    updatedAt: rawDbProfile.updatedAt,
  };

  beforeEach(async () => {
    loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
        event: jest.fn(),
      }),
    } as unknown as jest.Mocked<LoggerService>;

    identityCryptoServiceMock = {
      encryptText: jest
        .fn()
        .mockImplementation((val: string) =>
          Promise.resolve(`enc:v1:test-key:iv:tag:wrapped:${val}`),
        ),
      decryptText: jest.fn().mockImplementation((val?: string | null) => {
        if (!val) return Promise.resolve(null);
        if (val.startsWith('enc:v1:')) {
          const parts = val.split(':');
          return Promise.resolve(parts[parts.length - 1]);
        }
        return Promise.resolve(null);
      }),
      isEncryptedText: jest
        .fn()
        .mockImplementation(
          (val?: string | null) =>
            typeof val === 'string' && val.startsWith('enc:v1:'),
        ),
    } as unknown as jest.Mocked<IdentityCryptoService>;

    jwtAuthCacheServiceMock = {
      revokeAllBefore: jest.fn().mockResolvedValue(undefined),
      revokeUser: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        ProfilesService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: IdentityCryptoService,
          useValue: identityCryptoServiceMock,
        },
        {
          provide: JwtAuthCacheService,
          useValue: jwtAuthCacheServiceMock,
        },
      ],
    }).compile();

    service = module.get<ProfilesService>(ProfilesService);
    prisma = module.get(PrismaService);
    eventEmitter = module.get(EventEmitter2);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createProfile', () => {
    const createDto: CreateProfileRequestDto = {
      firstName: 'John',
      lastName: 'Doe',
      dateOfBirth: '1990-01-01T00:00:00.000Z',
    };

    it('should successfully create a profile with encrypted names and return decrypted', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);
      prisma.userProfile.create.mockResolvedValue(rawDbProfile);

      // Act
      const result = await service.createProfile(userId, createDto);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.userProfile.create).toHaveBeenCalledWith({
        data: {
          userId,
          ...createDto,
          firstName: 'enc:v1:test-key:iv:tag:wrapped:John',
          lastName: 'enc:v1:test-key:iv:tag:wrapped:Doe',
          dateOfBirth: DateUtil.parse(createDto.dateOfBirth!),
        },
      });
      expect(result).toEqual(expectedDecryptedProfile);
    });

    it('should successfully create a profile without dateOfBirth', async () => {
      // Arrange
      const dtoWithoutDob: CreateProfileRequestDto = {
        firstName: 'John',
        lastName: 'Doe',
      };
      const rawProfileWithoutDob = { ...rawDbProfile, dateOfBirth: null };
      const expectedWithoutDob = {
        ...expectedDecryptedProfile,
        dateOfBirth: null,
      };

      prisma.userProfile.findUnique.mockResolvedValue(null);
      prisma.userProfile.create.mockResolvedValue(rawProfileWithoutDob);

      // Act
      const result = await service.createProfile(userId, dtoWithoutDob);

      // Assert
      expect(prisma.userProfile.create).toHaveBeenCalledWith({
        data: {
          userId,
          ...dtoWithoutDob,
          firstName: 'enc:v1:test-key:iv:tag:wrapped:John',
          lastName: 'enc:v1:test-key:iv:tag:wrapped:Doe',
          dateOfBirth: null,
        },
      });
      expect(result).toEqual(expectedWithoutDob);
    });

    it('should throw ProfileAlreadyExistsException if profile already exists', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);

      // Act & Assert
      await expect(service.createProfile(userId, createDto)).rejects.toThrow(
        ProfileAlreadyExistsException,
      );
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.userProfile.create).not.toHaveBeenCalled();
    });

    it('should log and rethrow an error if create fails', async () => {
      // Arrange
      const dbError = new Error('Database Error');
      prisma.userProfile.findUnique.mockResolvedValue(null);
      prisma.userProfile.create.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.createProfile(userId, createDto)).rejects.toThrow(
        dbError,
      );
      expect(
        loggerServiceMock.forContext('ProfilesService').error,
      ).toHaveBeenCalled();
    });

    it('should throw InternalServerErrorException if firstName is not properly encrypted', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);
      identityCryptoServiceMock.encryptText.mockResolvedValueOnce(
        'unencrypted-plain-text',
      );

      // Act & Assert
      await expect(service.createProfile(userId, createDto)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(prisma.userProfile.create).not.toHaveBeenCalled();
    });
  });

  describe('getProfileByUserId', () => {
    it('should return profile record if exists', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);

      // Act
      const result = await service.getProfileByUserId(userId);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(result).toEqual(rawDbProfile);
    });

    it('should throw ProfileNotFoundException if profile does not exist', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.getProfileByUserId(userId)).rejects.toThrow(
        ProfileNotFoundException,
      );
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
    });
  });

  describe('updateProfile', () => {
    const updateDto: UpdateProfileRequestDto = {
      firstName: 'Jane',
      lastName: 'Doe',
      dateOfBirth: '1995-01-01T00:00:00.000Z',
    };

    it('should update with encrypted names and return decrypted profile', async () => {
      // Arrange
      const rawUpdatedProfile: UserProfile = {
        ...rawDbProfile,
        firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
        dateOfBirth: DateUtil.parse('1995-01-01'),
      };
      const expectedUpdatedProfile: UserProfile = {
        ...expectedDecryptedProfile,
        firstName: 'Jane',
        dateOfBirth: DateUtil.parse('1995-01-01'),
      };

      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockResolvedValue(rawUpdatedProfile);

      // Act
      const result = await service.updateProfile(userId, updateDto);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { userId },
        data: {
          ...updateDto,
          firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
          lastName: 'enc:v1:test-key:iv:tag:wrapped:Doe',
          dateOfBirth: DateUtil.parse(updateDto.dateOfBirth!),
        },
      });
      expect(result).toEqual(rawUpdatedProfile);
    });

    it('should handle update without dateOfBirth', async () => {
      // Arrange
      const dtoWithoutDob: UpdateProfileRequestDto = {
        firstName: 'Jane',
        lastName: 'Doe',
      };
      const rawUpdatedProfile: UserProfile = {
        ...rawDbProfile,
        firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
        dateOfBirth: null,
      };

      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockResolvedValue(rawUpdatedProfile);

      // Act
      const result = await service.updateProfile(userId, dtoWithoutDob);

      // Assert
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { userId },
        data: {
          ...dtoWithoutDob,
          firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
          lastName: 'enc:v1:test-key:iv:tag:wrapped:Doe',
          dateOfBirth: null,
        },
      });
      expect(result).toEqual(rawUpdatedProfile);
    });

    it('should throw ProfileNotFoundException if profile does not exist', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.updateProfile(userId, updateDto)).rejects.toThrow(
        ProfileNotFoundException,
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('should log and rethrow an error if update fails', async () => {
      // Arrange
      const dbError = new Error('Database Error');
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.updateProfile(userId, updateDto)).rejects.toThrow(
        dbError,
      );
      expect(
        loggerServiceMock.forContext('ProfilesService').error,
      ).toHaveBeenCalled();
    });

    it('should throw InternalServerErrorException if updated name is not properly encrypted', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      identityCryptoServiceMock.encryptText.mockResolvedValueOnce(
        'unencrypted-plain-text',
      );

      // Act & Assert
      await expect(service.updateProfile(userId, updateDto)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });
  });

  describe('patchProfile', () => {
    const patchDto: PatchProfileRequestDto = {
      firstName: 'Jane',
    };

    it('should patch with encrypted name and return decrypted profile', async () => {
      // Arrange
      const rawPatchedProfile: UserProfile = {
        ...rawDbProfile,
        firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
      };
      const expectedPatchedProfile: UserProfile = {
        ...expectedDecryptedProfile,
        firstName: 'Jane',
      };

      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockResolvedValue(rawPatchedProfile);

      // Act
      const result = await service.patchProfile(userId, patchDto);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { userId },
        data: {
          ...patchDto,
          firstName: 'enc:v1:test-key:iv:tag:wrapped:Jane',
        },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'PROFILE_UPDATED',
          userId,
          resourceId: rawPatchedProfile.id,
          metadata: expect.objectContaining({
            updatedFields: ['firstName'],
          }),
        }),
      );
      expect(result).toEqual(rawPatchedProfile);
    });

    it('should handle patching dateOfBirth', async () => {
      // Arrange
      const dtoWithDob: PatchProfileRequestDto = {
        dateOfBirth: '1995-01-01T00:00:00.000Z',
      };
      const rawPatchedProfile = {
        ...rawDbProfile,
        dateOfBirth: DateUtil.parse(dtoWithDob.dateOfBirth!),
      };

      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockResolvedValue(rawPatchedProfile);

      // Act
      const result = await service.patchProfile(userId, dtoWithDob);

      // Assert
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { userId },
        data: {
          dateOfBirth: DateUtil.parse(dtoWithDob.dateOfBirth!),
        },
      });
      expect(result).toEqual(rawPatchedProfile);
    });

    it('should throw ProfileNotFoundException if profile does not exist', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.patchProfile(userId, patchDto)).rejects.toThrow(
        ProfileNotFoundException,
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('should log and rethrow an error if patch fails', async () => {
      // Arrange
      const dbError = new Error('Database Error');
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      prisma.userProfile.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.patchProfile(userId, patchDto)).rejects.toThrow(
        dbError,
      );
      expect(
        loggerServiceMock.forContext('ProfilesService').error,
      ).toHaveBeenCalled();
    });

    it('should throw InternalServerErrorException if patched name is not properly encrypted', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(rawDbProfile);
      identityCryptoServiceMock.encryptText.mockResolvedValueOnce(
        'unencrypted-plain-text',
      );

      // Act & Assert
      await expect(service.patchProfile(userId, patchDto)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteProfile', () => {
    it('should soft delete account, revoke sessions/cache, dissolve matches/likes, and detach identities', async () => {
      // Arrange
      const mockUser = { id: userId, deletedAt: null };
      const phoneHash = Buffer.from('phone-hash-bytes');
      prisma.user.findUnique.mockResolvedValue(mockUser as any);

      const mockTx = {
        user: { update: jest.fn() },
        userSession: { updateMany: jest.fn() },
        identity: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'id-phone-1',
              type: IdentityType.PHONE,
              publicValueHash: phoneHash,
            },
          ]),
          updateMany: jest.fn(),
        },
        authCredential: { updateMany: jest.fn() },
        device: { updateMany: jest.fn() },
        match: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'match-1',
              likeOneId: 'like-self',
              likeTwoId: 'like-counterpart',
              userOneId: userId,
              userTwoId: 'other-user-1',
            },
          ]),
          deleteMany: jest.fn(),
        },
        like: { updateMany: jest.fn() },
        block: { updateMany: jest.fn(), deleteMany: jest.fn() },
      };

      prisma.$transaction.mockImplementation(async (callback) => {
        return callback(mockTx as any);
      });

      // Act
      await service.deleteProfile(userId);

      // Assert
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: userId },
      });
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(mockTx.identity.findMany).toHaveBeenCalledWith({
        where: { userId, deletedAt: null },
        select: { id: true, type: true, publicValueHash: true },
      });
      expect(mockTx.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockTx.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(mockTx.authCredential.updateMany).toHaveBeenCalledWith({
        where: { userId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockTx.device.updateMany).toHaveBeenCalledWith({
        where: { userId, isActive: true },
        data: { isActive: false },
      });
      expect(mockTx.like.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['like-counterpart'] } },
        data: { status: LikeStatus.VOIDED },
      });
      expect(mockTx.match.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['match-1'] } },
      });
      expect(mockTx.like.updateMany).toHaveBeenCalledWith({
        where: { senderUserId: userId },
        data: { status: LikeStatus.DELETED, deletedAt: expect.any(Date) },
      });
      expect(mockTx.like.updateMany).toHaveBeenCalledWith({
        where: {
          targetIdentityId: { in: ['id-phone-1'] },
          status: LikeStatus.PENDING,
        },
        data: { status: LikeStatus.VOIDED },
      });
      expect(mockTx.block.updateMany).toHaveBeenCalledWith({
        where: { blockedUserId: userId },
        data: { blockedPhoneHash: phoneHash, blockedUserId: null },
      });
      expect(mockTx.identity.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['id-phone-1'] } },
        data: {
          userId: null,
          isVerified: false,
          deletedAt: expect.any(Date),
        },
      });
      expect(jwtAuthCacheServiceMock.revokeAllBefore).toHaveBeenCalledWith(
        userId,
      );
      expect(jwtAuthCacheServiceMock.revokeUser).toHaveBeenCalledWith(userId);
    });

    it('should delete phone-less block rows when deleted user has no phone identity', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        deletedAt: null,
      } as any);

      const mockTx = {
        user: { update: jest.fn() },
        userSession: { updateMany: jest.fn() },
        identity: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn(),
        },
        authCredential: { updateMany: jest.fn() },
        device: { updateMany: jest.fn() },
        match: {
          findMany: jest.fn().mockResolvedValue([]),
          deleteMany: jest.fn(),
        },
        like: { updateMany: jest.fn() },
        block: { updateMany: jest.fn(), deleteMany: jest.fn() },
      };

      prisma.$transaction.mockImplementation(async (callback) => {
        return callback(mockTx as any);
      });

      // Act
      await service.deleteProfile(userId);

      // Assert
      expect(mockTx.block.deleteMany).toHaveBeenCalledWith({
        where: { blockedUserId: userId },
      });
      expect(mockTx.block.updateMany).not.toHaveBeenCalled();
    });

    it('should throw ProfileNotFoundException if user does not exist or already deleted', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.deleteProfile(userId)).rejects.toThrow(
        ProfileNotFoundException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should log and rethrow an error if soft delete fails', async () => {
      // Arrange
      const mockUser = { id: userId, deletedAt: null };
      const dbError = new Error('Database Error');
      prisma.user.findUnique.mockResolvedValue(mockUser as any);
      prisma.$transaction.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.deleteProfile(userId)).rejects.toThrow(dbError);
      expect(
        loggerServiceMock.forContext('ProfilesService').error,
      ).toHaveBeenCalled();
    });
  });

  describe('profileExists', () => {
    it('should return true if profile exists', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue({
        userId,
      } as unknown as Awaited<
        ReturnType<typeof prisma.userProfile.findUnique>
      >);

      // Act
      const result = await service.profileExists(userId);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
        select: { userId: true },
      });
      expect(result).toBe(true);
    });

    it('should return false if profile does not exist', async () => {
      // Arrange
      prisma.userProfile.findUnique.mockResolvedValue(null);

      // Act
      const result = await service.profileExists(userId);

      // Assert
      expect(prisma.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId },
        select: { userId: true },
      });
      expect(result).toBe(false);
    });
  });
});
