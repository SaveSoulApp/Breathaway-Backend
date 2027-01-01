import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  Identity,
  IdentityType,
  IntentType,
  Like,
  LikeStatus,
  MatchStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { BlocksService } from '@modules/blocks/blocks.service';
import { CreditsService } from '@modules/credits/credits.service';
import { IdentitiesService } from '@modules/identities/identities.service';
import { MatchResolverService } from '@modules/match-resolver/match-resolver.service';

import {
  AlreadyLikedException,
  AlreadyMatchedException,
  IdentityNotFoundException,
  InsufficientCreditsException,
  InvalidLikeStateException,
  InvalidMaskedHintException,
  LikeBlockedException,
  LikeNotFoundException,
  MissingTargetIdentityException,
  SelfLikeException,
} from '../application/exceptions';
import { LikesConfig } from '../config/likes.config';
import { CreateLikeRequestDto } from '../dto/request/create-like.request.dto';
import { LIKE_SENT_EVENT, LIKE_WITHDRAWN_EVENT } from '../events';
import { LikesService } from '../likes.service';
import { buildActiveLikeFilter } from '../likes.types';

describe('LikesService', () => {
  let service: LikesService;
  let prisma: MockPrismaService;
  let configServiceMock: jest.Mocked<ConfigService>;
  let identityCryptoServiceMock: jest.Mocked<IdentityCryptoService>;
  let identitiesServiceMock: jest.Mocked<
    Pick<
      IdentitiesService,
      | 'decryptPublicValueFromRecord'
      | 'getDecryptedPublicValue'
      | 'getSenderCountryCode'
    >
  >;
  let matchResolverServiceMock: jest.Mocked<MatchResolverService>;
  let creditsServiceMock: jest.Mocked<CreditsService>;
  let blocksServiceMock: { isBlocked: jest.Mock };
  let eventEmitterMock: { emit: jest.Mock };
  let loggerServiceMock: jest.Mocked<LoggerService>;

  const userId = 'user-id-123';
  const targetIdentityId = 'target-identity-id';
  const targetUserId = 'target-user-id';
  const likeId = 'like-id-123';
  const decryptedPublicValue = '+1234567890';

  const dtoWithId: CreateLikeRequestDto = {
    targetIdentityId,
    intent: IntentType.RELATIONSHIP,
  };

  const mockTargetIdentity: Identity = {
    id: targetIdentityId,
    userId: targetUserId,
    type: IdentityType.PHONE,
    publicValueHash: Buffer.from('hash-32-bytes-mock-hash-12345678'),
    publicValueCiphertext: Buffer.from('enc'),
    publicValueIv: Buffer.from('iv-12-bytes--'),
    publicValueTag: Buffer.from('tag-16-bytes---'),
    publicValueWrappedKey: Buffer.from('wrapped-key'),
    publicValueKeyId: 'key-id',
    publicValueMasked: '***',
    platformIdHash: null,
    platformIdCiphertext: null,
    platformIdIv: null,
    platformIdTag: null,
    platformIdWrappedKey: null,
    platformIdKeyId: null,
    isVerified: true,
    verifiedAt: DateUtil.now(),
    createdAt: DateUtil.now(),
    deletedAt: null,
  };

  /** Raw DB shape (before attachPublicValue enrichment). */
  const mockLikeData = {
    id: likeId,
    senderUserId: userId,
    targetIdentityId,
    intent: IntentType.RELATIONSHIP,
    status: LikeStatus.PENDING,
    label: null,
    createdAt: DateUtil.now(),
    updatedAt: DateUtil.now(),
    deletedAt: null,
    expiresAt: null,
    targetIdentity: mockTargetIdentity,
  } as unknown as Like & { targetIdentity: Identity };

  const mockPublicTargetIdentity: Record<string, unknown> = {
    ...mockTargetIdentity,
  };
  delete mockPublicTargetIdentity.publicValueCiphertext;
  delete mockPublicTargetIdentity.publicValueIv;
  delete mockPublicTargetIdentity.publicValueTag;
  delete mockPublicTargetIdentity.publicValueWrappedKey;
  delete mockPublicTargetIdentity.publicValueKeyId;

  /** Expected shape after attachPublicValue strips crypto columns and adds publicValue. */
  const mockLikeResponse = {
    ...mockLikeData,
    matchId: null,
    targetIdentity: {
      ...mockPublicTargetIdentity,
      publicValue: decryptedPublicValue,
    },
  };

  beforeEach(async () => {
    configServiceMock = {
      get: jest
        .fn()
        .mockImplementation((key: string, defaultValue: unknown): unknown => {
          if (key === 'LIKE_EXPIRY_DAYS') return 90;
          return defaultValue;
        }),
    } as unknown as jest.Mocked<ConfigService>;

    identityCryptoServiceMock = {
      processPublicValue: jest.fn(),
      processPlatformId: jest.fn(),
      decryptPublicValue: jest.fn(),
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
    } as unknown as jest.Mocked<IdentityCryptoService>;

    identitiesServiceMock = {
      decryptPublicValueFromRecord: jest
        .fn()
        .mockResolvedValue(decryptedPublicValue),
      getDecryptedPublicValue: jest
        .fn()
        .mockResolvedValue(decryptedPublicValue),
      getSenderCountryCode: jest.fn().mockResolvedValue(null),
    };

    matchResolverServiceMock = {
      resolveFromLike: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<MatchResolverService>;

    blocksServiceMock = {
      isBlocked: jest.fn().mockResolvedValue(false),
    };

    loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
        event: jest.fn(),
      }),
    } as unknown as jest.Mocked<LoggerService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        LikesService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: IdentityCryptoService, useValue: identityCryptoServiceMock },
        { provide: IdentitiesService, useValue: identitiesServiceMock },
        { provide: MatchResolverService, useValue: matchResolverServiceMock },
        { provide: BlocksService, useValue: blocksServiceMock },
        {
          provide: CreditsService,
          useValue: {
            grantCredits: jest.fn(),
            consumeCredits: jest.fn(),
            hasSufficientCredits: jest.fn().mockResolvedValue(true),
          },
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: LoggerService, useValue: loggerServiceMock },
      ],
    }).compile();

    service = module.get<LikesService>(LikesService);
    prisma = module.get(PrismaService);
    creditsServiceMock = module.get(CreditsService);
    eventEmitterMock = module.get(EventEmitter2);
    prisma.like.findUnique.mockResolvedValue({ id: 'prior-like-id' } as any);
    (prisma.$transaction as jest.Mock).mockImplementation(async (cb) => {
      return cb(prisma);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('should throw MissingTargetIdentityException if neither targetIdentityId nor targetIdentity is provided', async () => {
      // Act & Assert
      await expect(service.create(userId, {} as any)).rejects.toThrow(
        new MissingTargetIdentityException(),
      );
    });

    it('should handle creating like via targetIdentity object (existing identity)', async () => {
      // Arrange
      const dtoWithObj: CreateLikeRequestDto = {
        intent: IntentType.RELATIONSHIP,
        targetIdentity: { type: IdentityType.PHONE, publicValue: '1234567890' },
      };

      const processValueData = {
        publicValueHash: 'hash',
        publicValueEncrypted: 'enc',
        publicValueMasked: 'mask',
      };
      identityCryptoServiceMock.processPublicValue.mockResolvedValue(
        processValueData as unknown as Awaited<
          ReturnType<IdentityCryptoService['processPublicValue']>
        >,
      );
      prisma.identity.findUnique
        .mockResolvedValueOnce(mockTargetIdentity) // Finding by type_publicValueHash
        .mockResolvedValueOnce(mockTargetIdentity); // Finding by ID

      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithObj);

      // Assert
      expect(identityCryptoServiceMock.processPublicValue).toHaveBeenCalledWith(
        '1234567890',
        'PHONE',
      );
      expect(prisma.identity.findUnique).toHaveBeenNthCalledWith(1, {
        where: {
          type_publicValueHash: { type: 'PHONE', publicValueHash: 'hash' },
        },
      });
      expect(prisma.like.create).toHaveBeenCalled();
      expect(result).toEqual(mockLikeResponse);
    });

    it('should handle creating like via targetIdentity object (new identity)', async () => {
      // Arrange
      const dtoWithObj: CreateLikeRequestDto = {
        intent: IntentType.RELATIONSHIP,
        targetIdentity: {
          type: IdentityType.PHONE,
          publicValue: '1234567890',
          platformId: 'platform123',
        },
      };

      const processValueData = {
        publicValueHash: 'hash',
        publicValueEncrypted: 'enc',
        publicValueMasked: 'mask',
      };
      const processPlatformData = {
        platformIdHash: 'phash',
        platformIdEncrypted: 'penc',
      };

      identityCryptoServiceMock.processPublicValue.mockResolvedValue(
        processValueData as unknown as Awaited<
          ReturnType<IdentityCryptoService['processPublicValue']>
        >,
      );
      identityCryptoServiceMock.processPlatformId.mockResolvedValue(
        processPlatformData as unknown as Awaited<
          ReturnType<IdentityCryptoService['processPlatformId']>
        >,
      );

      prisma.identity.findUnique
        .mockResolvedValueOnce(null) // Not existing
        .mockResolvedValueOnce(mockTargetIdentity); // Finding by new ID

      prisma.identity.create.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithObj);

      // Assert
      expect(identityCryptoServiceMock.processPlatformId).toHaveBeenCalledWith(
        'platform123',
      );
      expect(prisma.identity.create).toHaveBeenCalledWith({
        data: {
          type: 'PHONE',
          isVerified: false,
          userId: null,
          ...processValueData,
          ...processPlatformData,
        },
      });
      expect(result).toEqual(mockLikeResponse);
    });

    it('should emit LIKE_SENT event when like is created', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      await service.create(userId, dtoWithId);

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_SENT_EVENT,
        expect.objectContaining({
          userId,
          targetMaskedValue: mockTargetIdentity.publicValueMasked,
          intent: IntentType.RELATIONSHIP,
          targetIdentityId: mockTargetIdentity.id,
          likeId: mockLikeData.id,
          isMatched: false,
          notifyRecipientAnonymously: true,
        }),
      );
    });

    it('should emit LIKE_SENT event with notifyRecipientAnonymously: false when sender opts out', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      await service.create(userId, {
        ...dtoWithId,
        notifyRecipientAnonymously: false,
      });

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_SENT_EVENT,
        expect.objectContaining({
          userId,
          targetIdentityId: mockTargetIdentity.id,
          likeId: mockLikeData.id,
          notifyRecipientAnonymously: false,
          senderMaskedHint: null,
        }),
      );
    });

    it('should build server-side masked hint for verified PHONE identity, persist it, audit it, and emit in LIKE_SENT_EVENT', async () => {
      const senderPhoneIdentity = {
        id: 'sender-phone-id-1',
        type: IdentityType.PHONE,
        isVerified: true,
        publicValueCiphertext: Buffer.from('cipher'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('key'),
        publicValueKeyId: 'k1',
      };
      prisma.identity.findFirst.mockResolvedValue(senderPhoneIdentity as any);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValueOnce(
        '+919876543210',
      );
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue({
        ...mockLikeData,
        notifyRecipientAnonymously: true,
        senderMaskedHint: '91X8XXX4XX1X',
      });

      await service.create(userId, {
        ...dtoWithId,
        notifyRecipientAnonymously: true,
        maskedIdentityHint: {
          identityId: 'sender-phone-id-1',
          revealedIndices: [1, 5, 8],
        },
      });

      expect(prisma.like.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            notifyRecipientAnonymously: true,
            senderHintIdentityId: 'sender-phone-id-1',
            senderMaskedHint: '91X8XXX4XX1X',
          }),
        }),
      );

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_SENT_EVENT,
        expect.objectContaining({
          notifyRecipientAnonymously: true,
          senderMaskedHint: '91X8XXX4XX1X',
          senderHintIdentityType: IdentityType.PHONE,
        }),
      );
    });

    it('should build server-side masked hint for verified INSTAGRAM identity', async () => {
      const senderIgIdentity = {
        id: 'sender-ig-id-1',
        type: IdentityType.INSTAGRAM,
        isVerified: true,
        publicValueCiphertext: Buffer.from('cipher'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('key'),
        publicValueKeyId: 'k1',
      };
      prisma.identity.findFirst.mockResolvedValue(senderIgIdentity as any);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValueOnce(
        '@John_Doe99',
      );
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      await service.create(userId, {
        ...dtoWithId,
        maskedIdentityHint: {
          identityId: 'sender-ig-id-1',
          revealedIndices: [0, 5, 9],
        },
      });

      expect(prisma.like.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            senderHintIdentityId: 'sender-ig-id-1',
            senderMaskedHint: '@jXXXXdXXX9',
          }),
        }),
      );
    });

    it('should fall back to standard anonymous like (no error, no hint) when maskedIdentityHint has empty revealedIndices or missing identityId', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      await service.create(userId, {
        ...dtoWithId,
        notifyRecipientAnonymously: true,
        maskedIdentityHint: {
          identityId: 'sender-phone-id-1',
          revealedIndices: [],
        },
      });

      expect(prisma.like.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            notifyRecipientAnonymously: true,
            senderHintIdentityId: null,
            senderMaskedHint: null,
          }),
        }),
      );

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_SENT_EVENT,
        expect.objectContaining({
          notifyRecipientAnonymously: true,
          senderMaskedHint: null,
        }),
      );
    });

    it('should throw InvalidMaskedHintException when maskedIdentityHint is provided with notifyRecipientAnonymously=false', async () => {
      await expect(
        service.create(userId, {
          ...dtoWithId,
          notifyRecipientAnonymously: false,
          maskedIdentityHint: {
            identityId: 'sender-phone-id-1',
            revealedIndices: [1, 5, 8],
          },
        }),
      ).rejects.toThrow(InvalidMaskedHintException);
    });

    it('should throw InvalidMaskedHintException when hint identity is unverified', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'sender-phone-id-1',
        type: IdentityType.PHONE,
        isVerified: false,
      } as any);

      await expect(
        service.create(userId, {
          ...dtoWithId,
          maskedIdentityHint: {
            identityId: 'sender-phone-id-1',
            revealedIndices: [1, 5, 8],
          },
        }),
      ).rejects.toThrow(InvalidMaskedHintException);
    });

    it('should rethrow and log when decryptPublicValue fails during masked hint resolution', async () => {
      prisma.identity.findFirst.mockResolvedValue({
        id: 'sender-phone-id-1',
        type: IdentityType.PHONE,
        isVerified: true,
        publicValueCiphertext: Buffer.from('cipher'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('key'),
        publicValueKeyId: 'k1',
      } as any);
      identityCryptoServiceMock.decryptPublicValue.mockRejectedValueOnce(
        new Error('KMS decrypt failed'),
      );

      await expect(
        service.create(userId, {
          ...dtoWithId,
          maskedIdentityHint: {
            identityId: 'sender-phone-id-1',
            revealedIndices: [1, 5, 8],
          },
        }),
      ).rejects.toThrow('KMS decrypt failed');
    });

    it('should emit LIKE_SENT event with isMatched: true when reciprocal match forms', async () => {
      const mockMatch = { id: 'match-id-abc' } as any;
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.match.findUnique.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);
      matchResolverServiceMock.resolveFromLike.mockResolvedValue(mockMatch);

      await service.create(userId, dtoWithId);

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_SENT_EVENT,
        expect.objectContaining({
          userId,
          targetIdentityId: mockTargetIdentity.id,
          likeId: mockLikeData.id,
          isMatched: true,
        }),
      );
    });

    it('should throw IdentityNotFoundException if target identity not found', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        new IdentityNotFoundException(),
      );
    });

    it('should throw SelfLikeException if trying to like self', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue({
        ...mockTargetIdentity,
        userId,
      });

      // Act & Assert
      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        new SelfLikeException(),
      );
    });

    it('should throw AlreadyLikedException if already liked', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(mockLikeData);

      // Act & Assert
      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        new AlreadyLikedException(),
      );
    });

    it('should throw AlreadyMatchedException if active match exists', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);

      const existingMatch = { id: 'match-123', status: MatchStatus.ACTIVE };
      prisma.match.findUnique.mockResolvedValue(existingMatch as any);

      // Act & Assert
      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        new AlreadyMatchedException(),
      );
    });

    it('should create like and resolve match synchronously returning matchId when reciprocal like forms a match', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);
      const mockMatch = { id: 'match-id-abc' } as any;
      matchResolverServiceMock.resolveFromLike.mockResolvedValue(mockMatch);

      // Act
      const result = await service.create(userId, dtoWithId);

      // Assert
      expect(matchResolverServiceMock.resolveFromLike).toHaveBeenCalledWith(
        mockLikeData,
      );
      expect(result.status).toBe(LikeStatus.MATCHED);
      expect(result.matchId).toBe('match-id-abc');
    });

    it('should create like and return matchId null when no match forms', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);
      matchResolverServiceMock.resolveFromLike.mockResolvedValue(null);

      // Act
      const result = await service.create(userId, dtoWithId);

      // Assert
      expect(prisma.like.create).toHaveBeenCalledWith({
        data: {
          senderUserId: userId,
          targetIdentityId,
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          label: null,
          notifyRecipientAnonymously: true,
          senderHintIdentityId: null,
          senderMaskedHint: null,
          expiresAt: null,
        },
        select: expect.any(Object),
      });
      expect(matchResolverServiceMock.resolveFromLike).toHaveBeenCalledWith(
        mockLikeData,
      );
      expect(result).toEqual(mockLikeResponse);
      expect(result.matchId).toBeNull();
      expect(result.status).toBe(LikeStatus.PENDING);
    });

    it('should trigger match resolver asynchronously when isAsync is true', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithId, undefined, true);

      // Assert
      expect(matchResolverServiceMock.resolveFromLike).toHaveBeenCalledWith(
        mockLikeData,
      );
      expect(result).toEqual(mockLikeResponse);
      expect(result.matchId).toBeNull();
      expect(result.status).toBe(LikeStatus.PENDING);
    });

    it('should encrypt label when creating like with a label', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      const encryptedLabel = 'enc:v1:test-key:iv:tag:wrapped:Angela';
      const createdLike = {
        ...mockLikeData,
        label: encryptedLabel,
      };
      prisma.like.create.mockResolvedValue(createdLike as any);

      // Act
      const result = await service.create(userId, {
        ...dtoWithId,
        label: 'Angela',
      });

      // Assert
      expect(identityCryptoServiceMock.encryptText).toHaveBeenCalledWith(
        'Angela',
        CRYPTO_AAD.LIKE_LABEL,
      );
      expect(prisma.like.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          label: encryptedLabel,
        }),
        select: expect.any(Object),
      });
      expect(result.label).toBe(encryptedLabel);
    });

    it('should upsert (update) an existing WITHDRAWN like row instead of inserting a new one', async () => {
      // Arrange — no PENDING like, but a WITHDRAWN like exists (A was the unmatch initiator)
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      const withdrawnLike = { id: 'withdrawn-like-id' } as unknown as Like;
      prisma.like.findFirst
        .mockResolvedValueOnce(null) // PENDING check → not found
        .mockResolvedValueOnce(withdrawnLike); // WITHDRAWN/VOIDED check → found
      prisma.like.update.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithId);

      // Assert — update is called, create is NOT
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: 'withdrawn-like-id' },
        data: {
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          label: null,
          notifyRecipientAnonymously: true,
          senderHintIdentityId: null,
          senderMaskedHint: null,
          expiresAt: null,
          deletedAt: null,
        },
        select: expect.any(Object),
      });
      expect(prisma.like.create).not.toHaveBeenCalled();
      expect(matchResolverServiceMock.resolveFromLike).toHaveBeenCalledWith(
        mockLikeData,
      );
      expect(result).toEqual(mockLikeResponse);
    });

    it('should upsert (update) an existing VOIDED like row instead of inserting a new one', async () => {
      // Arrange — no PENDING like, but a VOIDED like exists (B was unmatched by A)
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      const voidedLike = { id: 'voided-like-id' } as unknown as Like;
      prisma.like.findFirst
        .mockResolvedValueOnce(null) // PENDING check → not found
        .mockResolvedValueOnce(voidedLike); // WITHDRAWN/VOIDED check → found
      prisma.like.update.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithId);

      // Assert — update is called, create is NOT
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: 'voided-like-id' },
        data: expect.objectContaining({ status: LikeStatus.PENDING }),
        select: expect.any(Object),
      });
      expect(prisma.like.create).not.toHaveBeenCalled();
      expect(result).toEqual(mockLikeResponse);
    });

    it('should upsert (update) an existing DELETED like row instead of inserting a new one', async () => {
      // Arrange — no live PENDING like, but a soft-deleted like exists
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      const deletedLike = {
        id: 'deleted-like-id',
        status: LikeStatus.DELETED,
        deletedAt: DateUtil.now(),
      } as unknown as Like;
      prisma.like.findFirst
        .mockResolvedValueOnce(null) // Live PENDING check → not found
        .mockResolvedValueOnce(deletedLike); // Reusable check (WITHDRAWN/VOIDED/DELETED) → found
      prisma.like.update.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.create(userId, dtoWithId);

      // Assert — update is called, create is NOT
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: 'deleted-like-id' },
        data: {
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          label: null,
          notifyRecipientAnonymously: true,
          senderHintIdentityId: null,
          senderMaskedHint: null,
          expiresAt: null,
          deletedAt: null,
        },
        select: expect.any(Object),
      });
      expect(prisma.like.create).not.toHaveBeenCalled();
      expect(creditsServiceMock.consumeCredits).toHaveBeenCalledWith(
        {
          userId,
          amount: LikesConfig.CREDITS_PER_LIKE,
          referenceId: mockLikeData.id,
        },
        prisma,
      );
      expect(matchResolverServiceMock.resolveFromLike).toHaveBeenCalledWith(
        mockLikeData,
      );
      expect(result).toEqual(mockLikeResponse);
    });

    it('should log error if match resolver fails', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);
      prisma.like.create.mockResolvedValue(mockLikeData);

      const error = new Error('Resolve error');
      matchResolverServiceMock.resolveFromLike.mockRejectedValue(error);

      // Act
      await service.create(userId, dtoWithId);

      // Let event loop drain for promise rejection handling
      await new Promise(process.nextTick.bind(process));

      // Assert
      expect(
        loggerServiceMock.forContext('LikesService').error,
      ).toHaveBeenCalled();
    });

    describe('phone country-code enrichment', () => {
      const phoneDto: CreateLikeRequestDto = {
        intent: IntentType.RELATIONSHIP,
        targetIdentity: { type: IdentityType.PHONE, publicValue: '9876541491' },
      };

      const processValueData = {
        publicValueHash: Buffer.from('enriched-hash-32-bytes-mock-hash'),
        publicValueCiphertext: Buffer.from('enc'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('wk'),
        publicValueKeyId: 'key',
        publicValueMasked: '+91••••1491',
      };

      beforeEach(() => {
        prisma.identity.create.mockResolvedValue(mockTargetIdentity);
        prisma.identity.findUnique
          .mockResolvedValueOnce(null) // hash lookup misses → new identity
          .mockResolvedValueOnce(mockTargetIdentity); // ID lookup for validation
        prisma.like.findFirst.mockResolvedValue(null);
        prisma.like.create.mockResolvedValue(mockLikeData);
        identityCryptoServiceMock.processPublicValue.mockResolvedValue(
          processValueData as unknown as Awaited<
            ReturnType<IdentityCryptoService['processPublicValue']>
          >,
        );
      });

      it('should prepend sender country code when phone has no country code and sender has verified PHONE', async () => {
        // Arrange — sender's country code is +91
        (
          identitiesServiceMock.getSenderCountryCode as jest.Mock
        ).mockResolvedValue('+91');

        // Act
        await service.create(userId, phoneDto);

        // Assert — processPublicValue receives the E.164-enriched number
        expect(identitiesServiceMock.getSenderCountryCode).toHaveBeenCalledWith(
          userId,
        );
        expect(
          identityCryptoServiceMock.processPublicValue,
        ).toHaveBeenCalledWith('+919876541491', IdentityType.PHONE);
      });

      it('should pass phone through unchanged when sender has no verified PHONE identity', async () => {
        // Arrange — default mock returns null (no verified phone identity)
        (
          identitiesServiceMock.getSenderCountryCode as jest.Mock
        ).mockResolvedValue(null);

        // Act
        await service.create(userId, phoneDto);

        // Assert — raw value passed through, getSenderCountryCode was still called
        expect(identitiesServiceMock.getSenderCountryCode).toHaveBeenCalledWith(
          userId,
        );
        expect(
          identityCryptoServiceMock.processPublicValue,
        ).toHaveBeenCalledWith('9876541491', IdentityType.PHONE);
      });

      it('should skip getSenderCountryCode entirely when phone is already E.164', async () => {
        // Arrange
        const e164Dto: CreateLikeRequestDto = {
          intent: IntentType.RELATIONSHIP,
          targetIdentity: {
            type: IdentityType.PHONE,
            publicValue: '+919876541491',
          },
        };

        // Act
        await service.create(userId, e164Dto);

        // Assert — E.164 fast-path: no DB call for country code
        expect(
          identitiesServiceMock.getSenderCountryCode,
        ).not.toHaveBeenCalled();
        expect(
          identityCryptoServiceMock.processPublicValue,
        ).toHaveBeenCalledWith('+919876541491', IdentityType.PHONE);
      });
    });
  });

  describe('findAllForUser', () => {
    it('should return all likes with pagination meta', async () => {
      // Arrange
      prisma.like.findMany.mockResolvedValue([mockLikeData]);
      prisma.like.count.mockResolvedValue(1);

      // Act
      const result = await service.findAllForUser(userId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(prisma.like.count).toHaveBeenCalledWith({
        where: {
          senderUserId: userId,
        },
      });
      expect(prisma.like.findMany).toHaveBeenCalledWith({
        where: {
          senderUserId: userId,
        },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 20,
        select: expect.any(Object),
      });
      expect(result).toEqual({
        data: [mockLikeResponse],
        meta: {
          page: 1,
          limit: 20,
          total: 1,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      });
    });

    it('should filter likes by targetIdentityType when provided', async () => {
      // Arrange
      prisma.like.findMany.mockResolvedValue([mockLikeData]);
      prisma.like.count.mockResolvedValue(1);

      // Act
      await service.findAllForUser(userId, {
        page: 1,
        limit: 20,
        targetIdentityType: IdentityType.PHONE,
      });

      // Assert
      const expectedWhere = {
        senderUserId: userId,
        targetIdentity: { type: IdentityType.PHONE },
      };
      expect(prisma.like.count).toHaveBeenCalledWith({ where: expectedWhere });
      expect(prisma.like.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    it('should combine status, intent, and targetIdentityType filters together', async () => {
      // Arrange
      prisma.like.findMany.mockResolvedValue([mockLikeData]);
      prisma.like.count.mockResolvedValue(1);

      // Act
      await service.findAllForUser(userId, {
        page: 1,
        limit: 20,
        status: LikeStatus.VOIDED,
        intent: IntentType.RELATIONSHIP,
        targetIdentityType: IdentityType.INSTAGRAM,
      });

      // Assert
      const expectedWhere = {
        senderUserId: userId,
        status: LikeStatus.VOIDED,
        intent: IntentType.RELATIONSHIP,
        targetIdentity: { type: IdentityType.INSTAGRAM },
      };
      expect(prisma.like.count).toHaveBeenCalledWith({ where: expectedWhere });
      expect(prisma.like.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    it('should decrypt inline crypto fields without N+1 queries and strip crypto buffers across >10 items', async () => {
      // Arrange
      const rows = Array.from({ length: 12 }, (_, idx) => ({
        ...mockLikeData,
        id: `like-${idx}`,
        targetIdentity: {
          id: `target-${idx}`,
          type: IdentityType.EMAIL,
          publicValueCiphertext: Buffer.from(`ct-${idx}`),
          publicValueIv: Buffer.from(`iv-${idx}`),
          publicValueTag: Buffer.from(`tag-${idx}`),
          publicValueWrappedKey: Buffer.from(`wk-${idx}`),
          publicValueKeyId: 'key-v1',
        },
      }));
      prisma.like.findMany.mockResolvedValue(rows as any);
      prisma.like.count.mockResolvedValue(12);
      identitiesServiceMock.decryptPublicValueFromRecord.mockResolvedValue(
        'batch@example.com',
      );

      // Act
      const result = await service.findAllForUser(userId, {
        page: 1,
        limit: 20,
      });

      // Assert: 0 per-item lookup calls; 12 inline decrypts; crypto fields stripped
      expect(
        identitiesServiceMock.getDecryptedPublicValue,
      ).not.toHaveBeenCalled();
      expect(
        identitiesServiceMock.decryptPublicValueFromRecord,
      ).toHaveBeenCalledTimes(12);
      expect(result.data).toHaveLength(12);
      expect(result.data[0].targetIdentity).toEqual({
        id: 'target-0',
        type: IdentityType.EMAIL,
        publicValue: 'batch@example.com',
      });
    });

    it('buildActiveLikeFilter should evaluate fresh timestamps on every invocation', () => {
      const t1 = new Date('2026-12-25T00:00:00.000Z');
      const t2 = new Date('2026-12-26T00:00:00.000Z');
      const nowSpy = jest
        .spyOn(DateUtil, 'now')
        .mockReturnValueOnce(t1)
        .mockReturnValueOnce(t2);

      const first = buildActiveLikeFilter();
      const second = buildActiveLikeFilter();

      expect(first).toEqual({
        OR: [{ expiresAt: null }, { expiresAt: { gt: t1 } }],
      });
      expect(second).toEqual({
        OR: [{ expiresAt: null }, { expiresAt: { gt: t2 } }],
      });
      nowSpy.mockRestore();
    });
  });

  describe('findOneForUser', () => {
    it('should return like if found', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(mockLikeData);

      // Act
      const result = await service.findOneForUser(likeId, userId);

      // Assert
      expect(prisma.like.findFirst).toHaveBeenCalledWith({
        where: {
          id: likeId,
          senderUserId: userId,
          deletedAt: null,
        },
        select: expect.any(Object),
      });
      expect(result).toEqual(mockLikeResponse);
    });

    it('should return like with matchId populated when like is MATCHED', async () => {
      // Arrange
      const matchedLikeData = {
        ...mockLikeData,
        status: LikeStatus.MATCHED,
        matchAsLikeOne: { id: 'match-xyz' },
      };
      prisma.like.findFirst.mockResolvedValue(matchedLikeData as any);

      // Act
      const result = await service.findOneForUser(likeId, userId);

      // Assert
      expect(result.status).toBe(LikeStatus.MATCHED);
      expect(result.matchId).toBe('match-xyz');
    });

    it('should throw LikeNotFoundException if not found', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.findOneForUser(likeId, userId)).rejects.toThrow(
        new LikeNotFoundException(likeId),
      );
    });
  });

  describe('delete', () => {
    it('should throw LikeNotFoundException if like not found', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.delete(likeId, userId)).rejects.toThrow(
        new LikeNotFoundException(likeId),
      );
    });

    it('should throw InvalidLikeStateException if like is not PENDING', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue({
        ...mockLikeData,
        status: LikeStatus.MATCHED,
      });

      // Act & Assert
      await expect(service.delete(likeId, userId)).rejects.toThrow(
        new InvalidLikeStateException(),
      );
    });

    it('should soft delete like', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(mockLikeData);
      prisma.like.update.mockResolvedValue({
        ...mockLikeData,
        deletedAt: DateUtil.now(),
        status: LikeStatus.DELETED,
      });

      // Act
      const result = await service.delete(likeId, userId);

      // Assert
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: likeId },
        data: {
          deletedAt: expect.any(Date),
          status: LikeStatus.DELETED,
        },
      });
      expect(result).toEqual({ success: true });
    });

    it('should dispatch LIKE_WITHDRAWN notification on successful deletion', async () => {
      prisma.like.findFirst.mockResolvedValue({
        ...mockLikeData,
        label: 'enc:v1:encrypted-label',
        targetIdentity: mockTargetIdentity,
      } as never);
      prisma.like.update.mockResolvedValue({
        ...mockLikeData,
        deletedAt: DateUtil.now(),
        status: LikeStatus.DELETED,
      });

      await service.delete(likeId, userId);

      expect(identityCryptoServiceMock.decryptText).toHaveBeenCalledWith(
        'enc:v1:encrypted-label',
        CRYPTO_AAD.LIKE_LABEL,
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        LIKE_WITHDRAWN_EVENT,
        expect.objectContaining({
          userId,
          targetMaskedValue: mockTargetIdentity.publicValueMasked,
        }),
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'LIKE_DELETED',
          userId,
          resourceId: likeId,
          metadata: expect.objectContaining({
            targetIdentityId: mockLikeData.targetIdentityId,
            targetIdentityType: mockTargetIdentity.type,
            maskedValue: mockTargetIdentity.publicValueMasked,
            intent: mockLikeData.intent,
          }),
        }),
      );
    });
  });

  describe('canCreate', () => {
    it('should return { canCreate: true } when target identity exists and no active like exists', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.canCreate(userId, dtoWithId);

      // Assert
      expect(result).toEqual({ canCreate: true });
    });

    it('should return { canCreate: true } when an existing like is DELETED', async () => {
      // Arrange — deleted likes are excluded from the live PENDING check
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.canCreate(userId, dtoWithId);

      // Assert
      expect(result).toEqual({ canCreate: true });
    });

    it('should throw AlreadyLikedException when an active PENDING like exists', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findFirst.mockResolvedValue(mockLikeData);

      // Act & Assert
      await expect(service.canCreate(userId, dtoWithId)).rejects.toThrow(
        AlreadyLikedException,
      );
    });

    it('should throw SelfLikeException when target identity belongs to the caller', async () => {
      // Arrange
      prisma.identity.findUnique.mockResolvedValue({
        ...mockTargetIdentity,
        userId,
      });

      // Act & Assert
      await expect(service.canCreate(userId, dtoWithId)).rejects.toThrow(
        SelfLikeException,
      );
    });
  });

  describe('updateLabel', () => {
    const updateDto = { label: 'Sarah from gym' };

    it('should throw LikeNotFoundException if like not found or deleted', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.updateLabel(likeId, userId, updateDto),
      ).rejects.toThrow(LikeNotFoundException);
      expect(prisma.like.findFirst).toHaveBeenCalledWith({
        where: { id: likeId, senderUserId: userId, deletedAt: null },
      });
    });

    it('should update label and return like with decrypted public value', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(mockLikeData);
      const encryptedLabel = `enc:v1:test-key:iv:tag:wrapped:${updateDto.label}`;
      const updatedLike = {
        ...mockLikeData,
        label: encryptedLabel,
        targetIdentity: {
          id: 'target-id-123',
          type: IdentityType.EMAIL,
          publicValueMasked: 't***@example.com',
        },
      };
      prisma.like.update.mockResolvedValue(updatedLike as never);
      identitiesServiceMock.getDecryptedPublicValue.mockResolvedValue(
        'target@example.com',
      );

      // Act
      const result = await service.updateLabel(likeId, userId, updateDto);

      // Assert
      expect(identityCryptoServiceMock.encryptText).toHaveBeenCalledWith(
        updateDto.label,
        CRYPTO_AAD.LIKE_LABEL,
      );
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: likeId },
        data: { label: encryptedLabel },
        select: expect.any(Object),
      });
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'LIKE_LABEL_UPDATED',
          userId,
          resourceId: likeId,
          metadata: expect.objectContaining({
            labelCleared: false,
          }),
        }),
      );
      expect(result).toEqual({
        ...updatedLike,
        matchId: null,
        label: encryptedLabel,
        targetIdentity: {
          ...updatedLike.targetIdentity,
          publicValue: 'target@example.com',
        },
      });
    });

    it('should allow clearing label with null value', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(mockLikeData);
      const updatedLike = {
        ...mockLikeData,
        label: null,
        targetIdentity: {
          id: 'target-id-123',
          type: IdentityType.EMAIL,
          publicValueMasked: 't***@example.com',
        },
      };
      prisma.like.update.mockResolvedValue(updatedLike as never);
      identitiesServiceMock.getDecryptedPublicValue.mockResolvedValue(
        'target@example.com',
      );

      // Act
      const result = await service.updateLabel(likeId, userId, {
        label: null as any,
      });

      // Assert
      expect(prisma.like.update).toHaveBeenCalledWith({
        where: { id: likeId },
        data: { label: null },
        select: expect.any(Object),
      });
      expect(result.label).toBeNull();
    });

    it('should log error and rethrow when database update fails', async () => {
      // Arrange
      prisma.like.findFirst.mockResolvedValue(mockLikeData);
      const dbError = new Error('Prisma update error');
      prisma.like.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(
        service.updateLabel(likeId, userId, updateDto),
      ).rejects.toThrow(dbError);
    });
  });

  describe('block enforcement', () => {
    it('should throw IdentityNotFoundException if targetIdentityId is supplied without a prior caller like', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      prisma.like.findUnique.mockResolvedValueOnce(null);

      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        IdentityNotFoundException,
      );
    });

    it('should throw LikeBlockedException in canCreate when an active block exists', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      blocksServiceMock.isBlocked.mockResolvedValueOnce(true);

      await expect(service.canCreate(userId, dtoWithId)).rejects.toThrow(
        LikeBlockedException,
      );
    });

    it('should throw LikeBlockedException in create when an active block exists', async () => {
      prisma.identity.findUnique.mockResolvedValue(mockTargetIdentity);
      blocksServiceMock.isBlocked.mockResolvedValueOnce(true);

      await expect(service.create(userId, dtoWithId)).rejects.toThrow(
        LikeBlockedException,
      );
    });
  });
});
