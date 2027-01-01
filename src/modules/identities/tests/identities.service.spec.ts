import { ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { Identity, IdentityType } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { RedisService } from '@infrastructure/redis';
import { PubSubPublisherService } from '@modules/pubsub/pubsub-publisher.service';

import {
  IdentityAlreadyClaimedException,
  IdentityAlreadyExistsException,
  IdentityAlreadyVerifiedException,
  IdentityNotFoundException,
} from '../application/exceptions';
import {
  CreateIdentityRequestDto,
  LookupIdentityRequestDto,
  UpdateIdentityRequestDto,
} from '../dto';
import { IDENTITY_ADDED_EVENT, IDENTITY_REMOVED_EVENT } from '../events';
import { IdentitiesService } from '../identities.service';
import {
  mockCreateIdentityRequestDto,
  mockEncryptedData,
  mockIdentityData,
  mockIdentityId,
  mockIdentityResponse,
  mockLookupIdentityDto,
  mockPlatformIdData,
  mockUserId,
} from './mocks/identities.mock';

describe('IdentitiesService', () => {
  let service: IdentitiesService;
  let prisma: MockPrismaService;
  let encryption: jest.Mocked<IdentityCryptoService>;
  let pubSubPublisher: jest.Mocked<PubSubPublisherService>;
  let redisService: {
    get: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
    ttl: jest.Mock;
    incr: jest.Mock;
  };
  let eventEmitter: { emit: jest.Mock };
  let contextualLogger: {
    info: jest.Mock;
    error: jest.Mock;
    warn: jest.Mock;
    debug: jest.Mock;
    event: jest.Mock;
    log: jest.Mock;
  };

  beforeEach(async () => {
    eventEmitter = { emit: jest.fn() };

    contextualLogger = {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      event: jest.fn(),
      log: jest.fn(),
    };

    const mockEncryptionService = {
      processPublicValue: jest.fn(),
      processPlatformId: jest.fn(),
      decryptPublicValue: jest.fn(),
      decryptPlatformId: jest.fn(),
      maskPublicValue: jest.fn((val) => val),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockPubSubPublisherService = {
      publish: jest.fn().mockResolvedValue('mock-message-id'),
    };

    redisService = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
      ttl: jest.fn().mockResolvedValue(600),
      incr: jest.fn().mockResolvedValue(1),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        IdentitiesService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: IdentityCryptoService, useValue: mockEncryptionService },
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: PubSubPublisherService,
          useValue: mockPubSubPublisherService,
        },
        { provide: RedisService, useValue: redisService },
      ],
    }).compile();

    service = module.get<IdentitiesService>(IdentitiesService);

    prisma = module.get(PrismaService);
    encryption = module.get(IdentityCryptoService);
    pubSubPublisher = module.get(PubSubPublisherService);

    prisma.$transaction.mockImplementation(async (cb: any) => {
      if (typeof cb === 'function') {
        return cb(prisma);
      }
      return cb;
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('should successfully create an identity', async () => {
      // Arrange

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue(null);

      prisma.identity.create.mockResolvedValue(mockIdentityData as Identity);

      // Act

      const result = await service.create(
        mockUserId,
        mockCreateIdentityRequestDto as CreateIdentityRequestDto,
      );

      // Assert

      expect(encryption.processPublicValue).toHaveBeenCalledWith(
        mockCreateIdentityRequestDto.publicValue,
        mockCreateIdentityRequestDto.type,
      );

      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          type: mockCreateIdentityRequestDto.type,
          OR: [{ publicValueHash: mockEncryptedData.publicValueHash }],
        },
      });

      expect(prisma.identity.create).toHaveBeenCalledWith({
        data: {
          type: mockCreateIdentityRequestDto.type,
          userId: mockUserId,
          isVerified: false,
          ...mockEncryptedData,
        },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should emit IDENTITY_ADDED event when identity is created', async () => {
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue(null);
      prisma.identity.create.mockResolvedValue(mockIdentityData as Identity);

      await service.create(
        mockUserId,
        mockCreateIdentityRequestDto as CreateIdentityRequestDto,
      );

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        IDENTITY_ADDED_EVENT,
        expect.objectContaining({
          userId: mockUserId,
          identityType: mockCreateIdentityRequestDto.type,
        }),
      );
    });

    it('should successfully create an identity with platformId', async () => {
      // Arrange
      const dtoWithPlatform = {
        ...mockCreateIdentityRequestDto,
        platformId: '12345',
      };

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);

      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValue(null);

      prisma.identity.create.mockResolvedValue({
        ...mockIdentityData,
        ...mockPlatformIdData,
      } as Identity);

      // Act

      const result = await service.create(
        mockUserId,
        dtoWithPlatform as CreateIdentityRequestDto,
      );

      // Assert

      expect(encryption.processPlatformId).toHaveBeenCalledWith(
        dtoWithPlatform.platformId,
      );

      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          type: dtoWithPlatform.type,
          OR: [
            { publicValueHash: mockEncryptedData.publicValueHash },
            { platformIdHash: mockPlatformIdData.platformIdHash },
          ],
        },
      });

      expect(prisma.identity.create).toHaveBeenCalledWith({
        data: {
          type: dtoWithPlatform.type,
          userId: mockUserId,
          isVerified: false,
          ...mockEncryptedData,
          ...mockPlatformIdData,
        },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should throw ConflictException if identity already exists', async () => {
      // Arrange

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);

      prisma.identity.findFirst.mockResolvedValue({
        ...mockIdentityData,
        isVerified: true,
      } as Identity);

      // Act & Assert
      await expect(
        service.create(
          mockUserId,
          mockCreateIdentityRequestDto as CreateIdentityRequestDto,
        ),
      ).rejects.toThrow(IdentityAlreadyExistsException);
    });

    it('should throw ConflictException if unverified identity is already owned by another user', async () => {
      // Arrange
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue({
        ...mockIdentityData,
        userId: 'other-user-id',
        isVerified: false,
      } as Identity);

      // Act & Assert
      await expect(
        service.create(
          mockUserId,
          mockCreateIdentityRequestDto as CreateIdentityRequestDto,
        ),
      ).rejects.toThrow(IdentityAlreadyExistsException);
      expect(prisma.identity.update).not.toHaveBeenCalled();
    });

    it('should store pending Instagram handle in Redis with TTL and return ephemeral response without database write', async () => {
      const instagramDto = {
        type: IdentityType.INSTAGRAM,
        publicValue: 'mohit_insta',
      };
      encryption.processPublicValue.mockResolvedValue({
        ...mockEncryptedData,
        publicValueMasked: 'm••••a',
      });
      prisma.identity.findFirst.mockResolvedValue(null);

      const result = await service.create(mockUserId, instagramDto);

      expect(prisma.identity.create).not.toHaveBeenCalled();
      expect(prisma.identity.update).not.toHaveBeenCalled();
      expect(redisService.set).toHaveBeenCalledWith(
        `pending_identity:instagram:${mockUserId}`,
        'mohit_insta',
        'EX',
        900,
      );
      expect(result).toEqual(
        expect.objectContaining({
          id: `pending_${mockUserId}_instagram`,
          type: IdentityType.INSTAGRAM,
          isVerified: false,
          publicValueMasked: 'm••••a',
          userId: mockUserId,
        }),
      );
    });

    it('should store pending Instagram handle in Redis even if handle is owned by another user (deferred check)', async () => {
      const instagramDto = {
        type: IdentityType.INSTAGRAM,
        publicValue: 'mohit_insta',
      };
      prisma.identity.findFirst.mockResolvedValue(null);
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      redisService.set.mockResolvedValue('OK');

      const result = await service.create(mockUserId, instagramDto);

      expect(prisma.identity.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          userId: mockUserId,
          type: IdentityType.INSTAGRAM,
          isVerified: true,
          deletedAt: null,
        },
      });
      expect(redisService.set).toHaveBeenCalledWith(
        `pending_identity:instagram:${mockUserId}`,
        'mohit_insta',
        'EX',
        900,
      );
      expect(result).toEqual(
        expect.objectContaining({
          id: `pending_${mockUserId}_instagram`,
          type: IdentityType.INSTAGRAM,
          isVerified: false,
          userId: mockUserId,
        }),
      );
    });

    it('should throw IdentityAlreadyVerifiedException if caller already has a verified Instagram identity', async () => {
      const instagramDto = {
        type: IdentityType.INSTAGRAM,
        publicValue: 'mohit_insta',
      };
      prisma.identity.findFirst.mockResolvedValue({
        ...mockIdentityData,
        type: IdentityType.INSTAGRAM,
        userId: mockUserId,
        isVerified: true,
      } as Identity);

      const promise = service.create(mockUserId, instagramDto);
      await expect(promise).rejects.toThrow(IdentityAlreadyVerifiedException);
      await expect(promise).rejects.toMatchObject({
        code: 'IDENTITY_ALREADY_VERIFIED',
      });
      expect(redisService.set).not.toHaveBeenCalled();
    });
  });

  describe('findAllByUser', () => {
    it('should return all active identities for a user', async () => {
      // Arrange

      prisma.identity.findMany.mockResolvedValue([
        mockIdentityData as Identity,
      ]);

      // Act
      const result = await service.findAllByUser(mockUserId);

      // Assert

      expect(prisma.identity.findMany).toHaveBeenCalledWith({
        where: { userId: mockUserId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          type: true,
          publicValueMasked: true,
          isVerified: true,
          verifiedAt: true,
          createdAt: true,
          deletedAt: true,
          userId: true,
        },
      });
      expect(result).toEqual([mockIdentityResponse]);
    });

    it('should return empty array if user has no identities', async () => {
      // Arrange
      prisma.identity.findMany.mockResolvedValue([]);

      // Act
      const result = await service.findAllByUser(mockUserId);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('findAllCompleteByUser', () => {
    it('should return all complete identities for a user without platformId', async () => {
      // Arrange

      prisma.identity.findMany.mockResolvedValue([
        mockIdentityData as Identity,
      ]);
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');

      // Act
      const result = await service.findAllCompleteByUser(mockUserId);

      // Assert

      expect(prisma.identity.findMany).toHaveBeenCalledWith({
        where: { userId: mockUserId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          type: true,
          publicValueMasked: true,
          isVerified: true,
          verifiedAt: true,
          createdAt: true,
          deletedAt: true,
          userId: true,
          publicValueCiphertext: true,
          publicValueIv: true,
          publicValueTag: true,
          publicValueWrappedKey: true,
          publicValueKeyId: true,
          platformIdCiphertext: true,
          platformIdIv: true,
          platformIdTag: true,
          platformIdWrappedKey: true,
          platformIdKeyId: true,
        },
      });

      expect(encryption.decryptPublicValue).toHaveBeenCalledWith({
        publicValueCiphertext: mockIdentityData.publicValueCiphertext,
        publicValueIv: mockIdentityData.publicValueIv,
        publicValueTag: mockIdentityData.publicValueTag,
        publicValueWrappedKey: mockIdentityData.publicValueWrappedKey,
        publicValueKeyId: mockIdentityData.publicValueKeyId,
      });
      expect(result).toEqual([
        {
          ...mockIdentityResponse,
          publicValue: 'test@example.com',
          platformId: null,
        },
      ]);
    });

    it('should return all complete identities for a user with platformId', async () => {
      // Arrange
      const identityWithPlatform = {
        ...mockIdentityData,
        ...mockPlatformIdData,
      };

      prisma.identity.findMany.mockResolvedValue([
        identityWithPlatform as Identity,
      ]);
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');
      encryption.decryptPlatformId.mockResolvedValue('12345');

      // Act
      const result = await service.findAllCompleteByUser(mockUserId);

      // Assert

      expect(encryption.decryptPlatformId).toHaveBeenCalledWith({
        platformIdCiphertext: mockPlatformIdData.platformIdCiphertext,
        platformIdIv: mockPlatformIdData.platformIdIv,
        platformIdTag: mockPlatformIdData.platformIdTag,
        platformIdWrappedKey: mockPlatformIdData.platformIdWrappedKey,
        platformIdKeyId: mockPlatformIdData.platformIdKeyId,
      });
      expect(result).toEqual([
        {
          ...mockIdentityResponse,
          publicValue: 'test@example.com',
          platformId: '12345',
        },
      ]);
    });
  });

  describe('findOne', () => {
    it('should return an identity if found and owned by user', async () => {
      // Arrange

      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);

      // Act
      const result = await service.findOne(mockIdentityId, mockUserId);

      // Assert

      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: { id: mockIdentityId, userId: mockUserId, deletedAt: null },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should throw NotFoundException if identity not found', async () => {
      // Arrange
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.findOne(mockIdentityId, mockUserId),
      ).rejects.toThrow();
    });
  });

  describe('findOneComplete', () => {
    it('should return complete identity if found and owned by user', async () => {
      // Arrange
      const identityWithPlatform = {
        ...mockIdentityData,
        ...mockPlatformIdData,
      };

      prisma.identity.findFirst.mockResolvedValue(
        identityWithPlatform as Identity,
      );
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');
      encryption.decryptPlatformId.mockResolvedValue('12345');

      // Act
      const result = await service.findOneComplete(mockIdentityId, mockUserId);

      // Assert
      expect(result).toEqual({
        ...mockIdentityResponse,
        publicValue: 'test@example.com',
        platformId: '12345',
      });
    });

    it('should return complete identity without platformId', async () => {
      // Arrange

      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');

      // Act
      const result = await service.findOneComplete(mockIdentityId, mockUserId);

      // Assert
      expect(result).toEqual({
        ...mockIdentityResponse,
        publicValue: 'test@example.com',
        platformId: null,
      });
    });
  });

  describe('update', () => {
    it('should return identity if neither publicValue nor platformId are provided', async () => {
      // Arrange

      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);

      // Act

      const result = await service.update(
        mockIdentityId,
        mockUserId,
        {} as UpdateIdentityRequestDto,
      );

      // Assert
      expect(result).toEqual(mockIdentityResponse);

      expect(prisma.identity.update).not.toHaveBeenCalled();
    });

    it('should successfully update publicValue', async () => {
      // Arrange
      const dto = { publicValue: 'updated@example.com' };

      prisma.identity.findFirst.mockResolvedValueOnce(
        mockIdentityData as Identity,
      );

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValueOnce(null); // No duplicate

      prisma.identity.update.mockResolvedValue(mockIdentityData as Identity);

      // Act

      const result = await service.update(
        mockIdentityId,
        mockUserId,
        dto as UpdateIdentityRequestDto,
      );

      // Assert

      expect(encryption.processPublicValue).toHaveBeenCalledWith(
        dto.publicValue,
        mockIdentityData.type,
      );

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: mockIdentityId },
        data: {
          ...mockEncryptedData,
          isVerified: false,
          verifiedAt: null,
        },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should successfully update platformId', async () => {
      // Arrange
      const dto = { platformId: '54321' };

      prisma.identity.findFirst.mockResolvedValueOnce(
        mockIdentityData as Identity,
      );

      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValueOnce(null); // No duplicate

      prisma.identity.update.mockResolvedValue({
        ...mockIdentityData,
        ...mockPlatformIdData,
      } as Identity);

      // Act

      const result = await service.update(
        mockIdentityId,
        mockUserId,
        dto as UpdateIdentityRequestDto,
      );

      // Assert

      expect(encryption.processPlatformId).toHaveBeenCalledWith(dto.platformId);

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: mockIdentityId },
        data: {
          ...mockPlatformIdData,
          isVerified: false,
          verifiedAt: null,
        },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should successfully update both publicValue and platformId', async () => {
      // Arrange
      const dto = { publicValue: 'updated@example.com', platformId: '54321' };

      prisma.identity.findFirst.mockResolvedValueOnce(
        mockIdentityData as Identity,
      );

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);

      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValueOnce(null); // No duplicate

      prisma.identity.update.mockResolvedValue({
        ...mockIdentityData,
        ...mockPlatformIdData,
      } as Identity);

      // Act

      const result = await service.update(
        mockIdentityId,
        mockUserId,
        dto as UpdateIdentityRequestDto,
      );

      // Assert

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: mockIdentityId },
        data: {
          ...mockEncryptedData,
          ...mockPlatformIdData,
          isVerified: false,
          verifiedAt: null,
        },
      });
      expect(result).toEqual(mockIdentityResponse);
    });

    it('should throw ConflictException if updated values duplicate an existing identity', async () => {
      // Arrange
      const dto = { publicValue: 'updated@example.com' };

      prisma.identity.findFirst.mockResolvedValueOnce(
        mockIdentityData as Identity,
      );

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);

      prisma.identity.findFirst.mockResolvedValueOnce({
        ...mockIdentityData,
        id: 'other-id',
        isVerified: true,
      } as Identity); // Duplicate found

      // Act & Assert
      await expect(
        service.update(
          mockIdentityId,
          mockUserId,
          dto as UpdateIdentityRequestDto,
        ),
      ).rejects.toThrow(IdentityAlreadyExistsException);
    });

    it('should reset isVerified to false and clear verifiedAt when updating a verified identity', async () => {
      // Arrange
      const verifiedIdentity = {
        ...mockIdentityData,
        isVerified: true,
        verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      } as Identity;
      const dto = { publicValue: 'new-unverified@example.com' };

      prisma.identity.findFirst.mockResolvedValueOnce(verifiedIdentity);
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValueOnce(null);
      prisma.identity.update.mockResolvedValue({
        ...verifiedIdentity,
        ...mockEncryptedData,
        isVerified: false,
        verifiedAt: null,
      } as Identity);

      // Act
      const result = await service.update(
        mockIdentityId,
        mockUserId,
        dto as UpdateIdentityRequestDto,
      );

      // Assert
      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: mockIdentityId },
        data: {
          ...mockEncryptedData,
          isVerified: false,
          verifiedAt: null,
        },
      });
      expect(result.isVerified).toBe(false);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'IDENTITY_UPDATED',
          userId: mockUserId,
          resourceId: mockIdentityId,
        }),
      );
    });
  });

  describe('delete', () => {
    it('should soft delete an identity', async () => {
      // Arrange

      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);

      prisma.identity.update.mockResolvedValue(mockIdentityData as Identity);

      // Act
      await service.delete(mockIdentityId, mockUserId);

      // Assert

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: mockIdentityId },
        data: {
          deletedAt: expect.any(Date),
          userId: null,
          isVerified: false,
          verifiedAt: null,
        },
      });
    });

    it('should emit IDENTITY_REMOVED event on successful deletion', async () => {
      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);
      prisma.identity.update.mockResolvedValue(mockIdentityData as Identity);

      await service.delete(mockIdentityId, mockUserId);

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        IDENTITY_REMOVED_EVENT,
        expect.objectContaining({
          userId: mockUserId,
          identityType: mockIdentityData.type,
        }),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'IDENTITY_DELETED',
          userId: mockUserId,
          resourceId: mockIdentityId,
        }),
      );
    });

    it('should throw NotFoundException if identity not owned by user', async () => {
      // Arrange
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.delete(mockIdentityId, mockUserId),
      ).rejects.toThrow();

      expect(prisma.identity.update).not.toHaveBeenCalled();
    });
  });

  describe('update — findOwnedOrFail propagation', () => {
    it('should throw NotFoundException if identity not owned by user', async () => {
      // Arrange
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.update(mockIdentityId, mockUserId, {
          publicValue: 'new@example.com',
        } as UpdateIdentityRequestDto),
      ).rejects.toThrow(IdentityNotFoundException);

      expect(encryption.processPublicValue).not.toHaveBeenCalled();
      expect(prisma.identity.update).not.toHaveBeenCalled();
    });
  });

  describe('claimOrCreateIdentity', () => {
    const type = IdentityType.INSTAGRAM;
    const publicValue = 'instagram_user';
    const platformId = 'igid_123';

    it('should create a new identity when no existing record is found', async () => {
      // Arrange
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValue(null);

      const newIdentity = {
        ...mockIdentityData,
        type,
        isVerified: true,
        verifiedAt: DateUtil.now(),
        ...mockPlatformIdData,
      };
      prisma.identity.create.mockResolvedValue(newIdentity as Identity);

      // Act
      const result = await service.claimOrCreateIdentity(
        type,
        publicValue,
        platformId,
        mockUserId,
      );

      // Assert
      expect(encryption.processPublicValue).toHaveBeenCalledWith(
        publicValue,
        type,
      );
      expect(encryption.processPlatformId).toHaveBeenCalledWith(platformId);
      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          type,
          publicValueHash: mockEncryptedData.publicValueHash,
        },
      });
      expect(prisma.identity.create).toHaveBeenCalledWith({
        data: {
          type,
          userId: mockUserId,
          isVerified: true,
          verifiedAt: expect.any(Date),
          ...mockEncryptedData,
          ...mockPlatformIdData,
        },
      });
      expect(pubSubPublisher.publish).toHaveBeenCalled();
      expect(result).toMatchObject({ isVerified: true });
    });

    it('should claim (update) an existing unclaimed identity', async () => {
      // Arrange
      const unclaimedIdentity = { ...mockIdentityData, userId: null };

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValue(
        unclaimedIdentity as unknown as Identity,
      );

      const updatedIdentity = {
        ...mockIdentityData,
        userId: mockUserId,
        isVerified: true,
        verifiedAt: DateUtil.now(),
        ...mockPlatformIdData,
      };
      prisma.identity.update.mockResolvedValue(updatedIdentity as Identity);

      // Act
      const result = await service.claimOrCreateIdentity(
        type,
        publicValue,
        platformId,
        mockUserId,
      );

      // Assert
      expect(prisma.identity.create).not.toHaveBeenCalled();
      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: unclaimedIdentity.id },
        data: {
          userId: mockUserId,
          isVerified: true,
          verifiedAt: expect.any(Date),
          deletedAt: null,
          ...mockEncryptedData,
          ...mockPlatformIdData,
        },
      });
      expect(pubSubPublisher.publish).toHaveBeenCalled();
      expect(result).toMatchObject({ isVerified: true, userId: mockUserId });
    });

    it('should throw IdentityAlreadyClaimedException if identity is already claimed by another user', async () => {
      // Arrange
      const claimedByOther = {
        ...mockIdentityData,
        userId: 'other-user-999',
        isVerified: true,
      };

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValue(
        claimedByOther as unknown as Identity,
      );

      // Act & Assert
      await expect(
        service.claimOrCreateIdentity(
          type,
          publicValue,
          platformId,
          mockUserId,
        ),
      ).rejects.toThrow(IdentityAlreadyClaimedException);

      expect(prisma.identity.update).not.toHaveBeenCalled();
      expect(prisma.identity.create).not.toHaveBeenCalled();
      expect(pubSubPublisher.publish).not.toHaveBeenCalled();
    });
  });

  describe('findByPublicValue', () => {
    it('should return complete identity without platformId when fields are absent', async () => {
      // Arrange
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue(mockIdentityData as Identity);
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');

      // Act
      const result = await service.findByPublicValue(
        mockUserId,
        mockLookupIdentityDto as LookupIdentityRequestDto,
      );

      // Assert
      expect(encryption.processPublicValue).toHaveBeenCalledWith(
        mockLookupIdentityDto.publicValue,
        mockLookupIdentityDto.type,
      );
      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          type: mockLookupIdentityDto.type,
          publicValueHash: mockEncryptedData.publicValueHash,
          userId: mockUserId,
          deletedAt: null,
        },
      });
      expect(result).toEqual({
        ...mockIdentityResponse,
        publicValue: 'test@example.com',
        platformId: null,
      });
    });

    it('should return complete identity with decrypted platformId when fields are present', async () => {
      // Arrange
      const identityWithPlatform = {
        ...mockIdentityData,
        ...mockPlatformIdData,
      };

      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue(
        identityWithPlatform as Identity,
      );
      encryption.decryptPublicValue.mockResolvedValue('test@example.com');
      encryption.decryptPlatformId.mockResolvedValue('plat_12345');

      // Act
      const result = await service.findByPublicValue(
        mockUserId,
        mockLookupIdentityDto as LookupIdentityRequestDto,
      );

      // Assert
      expect(encryption.decryptPlatformId).toHaveBeenCalledWith({
        platformIdCiphertext: mockPlatformIdData.platformIdCiphertext,
        platformIdIv: mockPlatformIdData.platformIdIv,
        platformIdTag: mockPlatformIdData.platformIdTag,
        platformIdWrappedKey: mockPlatformIdData.platformIdWrappedKey,
        platformIdKeyId: mockPlatformIdData.platformIdKeyId,
      });
      expect(result).toEqual({
        ...mockIdentityResponse,
        publicValue: 'test@example.com',
        platformId: 'plat_12345',
      });
    });

    it('should throw NotFoundException when no identity matches', async () => {
      // Arrange
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.findByPublicValue(
          mockUserId,
          mockLookupIdentityDto as LookupIdentityRequestDto,
        ),
      ).rejects.toThrow(IdentityNotFoundException);

      expect(encryption.decryptPublicValue).not.toHaveBeenCalled();
    });
  });

  describe('publishIdentityClaimedEvent', () => {
    it('should log an error when PubSub publish rejects, without propagating the exception', async () => {
      // Arrange — use claimOrCreateIdentity (new path) to trigger the private helper
      encryption.processPublicValue.mockResolvedValue(mockEncryptedData);
      encryption.processPlatformId.mockResolvedValue(mockPlatformIdData);
      prisma.identity.findFirst.mockResolvedValue(null);
      prisma.identity.create.mockResolvedValue(mockIdentityData as Identity);

      const pubSubError = new Error('PubSub unavailable');
      pubSubPublisher.publish.mockRejectedValue(pubSubError);

      // Act — must not throw
      await expect(
        service.claimOrCreateIdentity(
          IdentityType.INSTAGRAM,
          'ig_user',
          'igid_456',
          mockUserId,
        ),
      ).resolves.not.toThrow();

      // Allow microtask queue to drain so the fire-and-forget .catch() runs
      await Promise.resolve();

      // Assert — error logged, exception swallowed
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to publish IDENTITY_CLAIMED event',
        expect.objectContaining({
          userId: mockUserId,
          step: 'publish_event',
          err: expect.objectContaining({ message: pubSubError.message }),
        }),
      );
    });
  });

  describe('getDecryptedPublicValue', () => {
    it('should throw IdentityNotFoundException if identity does not exist', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.getDecryptedPublicValue('non-existent-id'),
      ).rejects.toThrow(IdentityNotFoundException);
    });

    it('should decrypt and return plaintext public value when identity is found', async () => {
      // Arrange
      const identityRecord = {
        publicValueCiphertext: 'cipher-text',
        publicValueIv: 'iv',
        publicValueTag: 'tag',
        publicValueWrappedKey: 'wrapped-key',
        publicValueKeyId: 'key-id',
      };
      prisma.identity.findUnique.mockResolvedValue(identityRecord as any);
      encryption.decryptPublicValue.mockResolvedValue('decrypted-value');

      // Act
      const result = await service.getDecryptedPublicValue('identity-id-1');

      // Assert
      expect(prisma.identity.findUnique).toHaveBeenCalledWith({
        where: { id: 'identity-id-1' },
        select: {
          publicValueCiphertext: true,
          publicValueIv: true,
          publicValueTag: true,
          publicValueWrappedKey: true,
          publicValueKeyId: true,
        },
      });
      expect(encryption.decryptPublicValue).toHaveBeenCalledWith(
        identityRecord,
      );
      expect(result).toBe('decrypted-value');
    });
  });

  describe('decryptPublicValueFromRecord', () => {
    it('should decrypt inline crypto columns without querying prisma.identity', async () => {
      // Arrange
      const inlineRecord = {
        publicValueCiphertext: Buffer.from('cipher-text'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('wrapped-key'),
        publicValueKeyId: 'key-id',
      };
      encryption.decryptPublicValue.mockResolvedValue('inline@example.com');

      // Act
      const result = await service.decryptPublicValueFromRecord(inlineRecord);

      // Assert
      expect(prisma.identity.findUnique).not.toHaveBeenCalled();
      expect(encryption.decryptPublicValue).toHaveBeenCalledWith(inlineRecord);
      expect(result).toBe('inline@example.com');
    });
  });

  describe('getSenderCountryCode', () => {
    it('should return null when sender has no verified PHONE identity', async () => {
      // Arrange
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.getSenderCountryCode(mockUserId);

      // Assert
      expect(result).toBeNull();
      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          userId: mockUserId,
          type: IdentityType.PHONE,
          isVerified: true,
          deletedAt: null,
        },
        orderBy: { createdAt: 'asc' },
        select: expect.any(Object),
      });
    });

    it('should decrypt and return country code when verified PHONE identity exists', async () => {
      // Arrange — 919876543210 is India (+91)
      const phoneIdentity = {
        publicValueCiphertext: 'phone-cipher',
        publicValueIv: 'phone-iv',
        publicValueTag: 'phone-tag',
        publicValueWrappedKey: 'phone-wrapped-key',
        publicValueKeyId: 'phone-key-id',
      };
      prisma.identity.findFirst.mockResolvedValue(phoneIdentity as any);
      encryption.decryptPublicValue.mockResolvedValue('919876543210');

      // Act
      const result = await service.getSenderCountryCode(mockUserId);

      // Assert
      expect(result).toBe('+91');
    });

    it('should return null when decrypted phone cannot be parsed as valid E.164', async () => {
      // Arrange
      const phoneIdentity = {
        publicValueCiphertext: 'bad-cipher',
        publicValueIv: 'bad-iv',
        publicValueTag: 'bad-tag',
        publicValueWrappedKey: 'bad-wrapped-key',
        publicValueKeyId: 'bad-key-id',
      };
      prisma.identity.findFirst.mockResolvedValue(phoneIdentity as any);
      encryption.decryptPublicValue.mockResolvedValue('invalid-phone-digits');

      // Act
      const result = await service.getSenderCountryCode(mockUserId);

      // Assert
      expect(result).toBeNull();
    });
  });

  describe('getUserPhoneNumber', () => {
    it('should return null when user has no verified PHONE identity', async () => {
      // Arrange
      prisma.identity.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.getUserPhoneNumber(mockUserId);

      // Assert
      expect(result).toBeNull();
      expect(prisma.identity.findFirst).toHaveBeenCalledWith({
        where: {
          userId: mockUserId,
          type: IdentityType.PHONE,
          isVerified: true,
          deletedAt: null,
        },
        orderBy: { createdAt: 'asc' },
        select: {
          publicValueCiphertext: true,
          publicValueIv: true,
          publicValueTag: true,
          publicValueWrappedKey: true,
          publicValueKeyId: true,
        },
      });
    });

    it('should decrypt and return E.164 formatted phone number when verified PHONE identity exists', async () => {
      // Arrange
      const phoneIdentity = {
        publicValueCiphertext: 'phone-cipher',
        publicValueIv: 'phone-iv',
        publicValueTag: 'phone-tag',
        publicValueWrappedKey: 'phone-wrapped-key',
        publicValueKeyId: 'phone-key-id',
      };
      prisma.identity.findFirst.mockResolvedValue(phoneIdentity as any);
      encryption.decryptPublicValue.mockResolvedValue('919876543210');

      // Act
      const result = await service.getUserPhoneNumber(mockUserId);

      // Assert
      expect(result).toBe('+919876543210');
      expect(encryption.decryptPublicValue).toHaveBeenCalledWith(phoneIdentity);
    });

    it('should return null when decrypted phone cannot be parsed as valid E.164', async () => {
      // Arrange
      const phoneIdentity = {
        publicValueCiphertext: 'bad-cipher',
        publicValueIv: 'bad-iv',
        publicValueTag: 'bad-tag',
        publicValueWrappedKey: 'bad-wrapped-key',
        publicValueKeyId: 'bad-key-id',
      };
      prisma.identity.findFirst.mockResolvedValue(phoneIdentity as any);
      encryption.decryptPublicValue.mockResolvedValue('invalid-phone-digits');

      // Act
      const result = await service.getUserPhoneNumber(mockUserId);

      // Assert
      expect(result).toBeNull();
    });

    it('should return null when decryption throws an error', async () => {
      // Arrange
      const phoneIdentity = {
        publicValueCiphertext: 'bad-cipher',
        publicValueIv: 'bad-iv',
        publicValueTag: 'bad-tag',
        publicValueWrappedKey: 'bad-wrapped-key',
        publicValueKeyId: 'bad-key-id',
      };
      prisma.identity.findFirst.mockResolvedValue(phoneIdentity as any);
      encryption.decryptPublicValue.mockRejectedValue(
        new Error('Decryption failed'),
      );

      // Act
      const result = await service.getUserPhoneNumber(mockUserId);

      // Assert
      expect(result).toBeNull();
    });
  });
});
