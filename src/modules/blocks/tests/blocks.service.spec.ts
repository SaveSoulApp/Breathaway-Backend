import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  SelfBlockException,
  BlockTargetNotFoundException,
  AlreadyBlockedException,
  BlockNotFoundException,
} from '../application/exceptions';
import { Test, TestingModule } from '@nestjs/testing';
import { MatchStatus, User } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';

import { BlocksService } from '../blocks.service';
import { CreateBlockDto } from '../dto';
import { ClsService } from 'nestjs-cls';

describe('BlocksService', () => {
  let service: BlocksService;
  let prisma: MockPrismaService;
  let eventEmitter: { emit: jest.Mock };

  const userId = 'user-id-123';
  const blockedUserId = 'blocked-user-id';
  const blockId = 'block-id-123';

  const mockUser = {
    id: blockedUserId,
  } as unknown as User;

  const mockBlockData = {
    id: blockId,
    blockerUserId: userId,
    blockedUserId,
    blockedPhoneHash: null,
    createdAt: DateUtil.now(),
    deletedAt: null as Date | null,
    blocked: {
      id: blockedUserId,
      profile: {
        firstName: 'John',
        lastName: 'Doe',
      },
    },
  };

  const mockResponseData = {
    id: blockId,
    createdAt: mockBlockData.createdAt,
    blockedUser: {
      id: blockedUserId,
      firstName: 'John',
      lastName: 'Doe',
      isDeleted: false,
    },
  };

  beforeEach(async () => {
    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
        event: jest.fn(),
      }),
    };

    const mockIdentityCryptoService = {
      decryptText: jest.fn().mockImplementation((val?: string | null) => {
        if (!val) return Promise.resolve(null);
        if (val.startsWith('enc:v1:')) {
          const parts = val.split(':');
          return Promise.resolve(parts[parts.length - 1]);
        }
        return Promise.resolve(val);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        BlocksService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
        {
          provide: IdentityCryptoService,
          useValue: mockIdentityCryptoService,
        },
      ],
    }).compile();

    service = module.get<BlocksService>(BlocksService);
    prisma = module.get(PrismaService);
    eventEmitter = module.get(EventEmitter2);
    (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
      cb(prisma),
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    const createDto: CreateBlockDto = { blockedUserId };

    it('should throw SelfBlockException if blocking self', async () => {
      // Act & Assert
      await expect(
        service.create(userId, { blockedUserId: userId }),
      ).rejects.toThrow(new SelfBlockException());
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('should throw BlockTargetNotFoundException if blocked user does not exist', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.create(userId, createDto)).rejects.toThrow(
        new BlockTargetNotFoundException(),
      );
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: blockedUserId },
        select: { id: true },
      });
      expect(prisma.block.findUnique).not.toHaveBeenCalled();
    });

    it('should throw AlreadyBlockedException if block already exists and is active', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue(mockUser);
      prisma.block.findUnique.mockResolvedValue(mockBlockData);

      // Act & Assert
      await expect(service.create(userId, createDto)).rejects.toThrow(
        new AlreadyBlockedException(),
      );
      expect(prisma.block.findUnique).toHaveBeenCalledWith({
        where: {
          blockerUserId_blockedUserId: {
            blockerUserId: userId,
            blockedUserId,
          },
        },
      });
      expect(prisma.block.update).not.toHaveBeenCalled();
      expect(prisma.block.create).not.toHaveBeenCalled();
    });

    it('should reactivate soft-deleted block if it exists', async () => {
      // Arrange
      const softDeletedBlock = { ...mockBlockData, deletedAt: DateUtil.now() };
      prisma.user.findUnique.mockResolvedValue(mockUser);
      prisma.block.findUnique.mockResolvedValue(softDeletedBlock);
      prisma.block.update.mockResolvedValue(mockBlockData); // reactivated

      // Act
      const result = await service.create(userId, createDto);

      // Assert
      expect(prisma.block.update).toHaveBeenCalledWith({
        where: { id: softDeletedBlock.id },
        data: {
          deletedAt: null,
          createdAt: expect.any(Date),
        },
        select: {
          id: true,
          createdAt: true,
          blocked: {
            select: {
              id: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      });
      expect(prisma.block.create).not.toHaveBeenCalled();
      expect(result).toEqual(mockResponseData);
    });

    it('should create new block if it does not exist', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue(mockUser);
      prisma.block.findUnique.mockResolvedValue(null);
      prisma.block.create.mockResolvedValue(mockBlockData);

      // Act
      const result = await service.create(userId, createDto);

      // Assert
      expect(prisma.block.create).toHaveBeenCalledWith({
        data: {
          blockerUserId: userId,
          blockedUserId,
          blockedPhoneHash: null,
        },
        select: {
          id: true,
          createdAt: true,
          blocked: {
            select: {
              id: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      });
      const [userOneId, userTwoId] = [userId, blockedUserId].sort();
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: {
          userOneId,
          userTwoId,
          status: MatchStatus.ACTIVE,
          deletedAt: null,
        },
        data: { status: MatchStatus.BLOCKED },
      });
      expect(result).toEqual(mockResponseData);
    });

    it('should create new block and populate blockedPhoneHash when blocked user has phone', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue(mockUser);
      prisma.authCredential.findFirst.mockResolvedValue({
        valueHash: Buffer.from('mock-phone-hash-64'),
      } as any);
      prisma.block.findUnique.mockResolvedValue(null);
      prisma.block.create.mockResolvedValue({
        ...mockBlockData,
        blockedPhoneHash: Buffer.from('mock-phone-hash-64'),
      });

      // Act
      const result = await service.create(userId, createDto);

      // Assert
      expect(prisma.block.create).toHaveBeenCalledWith({
        data: {
          blockerUserId: userId,
          blockedUserId,
          blockedPhoneHash: Buffer.from('mock-phone-hash-64'),
        },
        select: expect.any(Object),
      });
      expect(result).toEqual(mockResponseData);
    });
  });

  describe('findAllForUser', () => {
    it('should return a mapped list of active blocked users', async () => {
      // Arrange
      prisma.block.findMany.mockResolvedValue([mockBlockData]);

      // Act
      const result = await service.findAllForUser(userId, 1, 50);

      // Assert
      expect(prisma.block.findMany).toHaveBeenCalledWith({
        where: {
          blockerUserId: userId,
          deletedAt: null,
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip: 0,
        take: 50,
        select: {
          id: true,
          createdAt: true,
          blocked: {
            select: {
              id: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      });
      expect(result).toEqual([mockResponseData]);
    });

    it('should serialize block response with isDeleted: true and friendly name when blocked user is deleted', async () => {
      // Arrange
      const deletedUserBlock = {
        ...mockBlockData,
        blocked: null,
      };
      prisma.block.findMany.mockResolvedValue([deletedUserBlock]);

      // Act
      const result = await service.findAllForUser(userId, 1, 50);

      // Assert
      expect(result[0].blockedUser).toEqual({
        id: null,
        firstName: 'Deleted User',
        lastName: null,
        isDeleted: true,
      });
    });
  });

  describe('findOneForUser', () => {
    it('should return mapped block if found', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue(mockBlockData);

      // Act
      const result = await service.findOneForUser(blockId, userId);

      // Assert
      expect(prisma.block.findFirst).toHaveBeenCalledWith({
        where: {
          id: blockId,
          blockerUserId: userId,
          deletedAt: null,
        },
        select: {
          id: true,
          createdAt: true,
          blocked: {
            select: {
              id: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      });
      expect(result).toEqual(mockResponseData);
    });

    it('should throw BlockNotFoundException if not found', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.findOneForUser(blockId, userId)).rejects.toThrow(
        new BlockNotFoundException(),
      );
    });
  });

  describe('delete', () => {
    it('should soft delete the block if found', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue(mockBlockData);
      prisma.block.update.mockResolvedValue({
        ...mockBlockData,
        deletedAt: DateUtil.now(),
      });

      // Act
      const result = await service.delete(blockId, userId);

      // Assert
      expect(prisma.block.findFirst).toHaveBeenCalledWith({
        where: {
          id: blockId,
          blockerUserId: userId,
          deletedAt: null,
        },
        select: { id: true, blockedUserId: true, blockedPhoneHash: true },
      });
      expect(prisma.block.update).toHaveBeenCalledWith({
        where: { id: blockId },
        data: {
          deletedAt: expect.any(Date),
        },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'BLOCK_DELETED',
          userId,
          resourceId: blockId,
          metadata: expect.objectContaining({
            unblockedUserId: mockBlockData.blockedUserId,
            isPhoneBlock: false,
          }),
        }),
      );
      expect(result).toEqual({ success: true });
    });

    it('should throw BlockNotFoundException if block not found', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.delete(blockId, userId)).rejects.toThrow(
        new BlockNotFoundException(),
      );
      expect(prisma.block.update).not.toHaveBeenCalled();
    });
  });

  describe('isBlocked', () => {
    it('should return true if a block exists between userA and userB', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue({
        id: blockId,
      } as unknown as Awaited<ReturnType<typeof prisma.block.findFirst>>);

      // Act
      const result = await service.isBlocked(userId, blockedUserId);

      // Assert
      expect(prisma.block.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [
            { blockerUserId: userId, blockedUserId: blockedUserId },
            { blockerUserId: blockedUserId, blockedUserId: userId },
          ],
          deletedAt: null,
        },
        select: { id: true },
      });
      expect(result).toBe(true);
    });

    it('should return false if no block exists', async () => {
      // Arrange
      prisma.block.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.isBlocked(userId, blockedUserId);

      // Assert
      expect(result).toBe(false);
    });
  });
});
