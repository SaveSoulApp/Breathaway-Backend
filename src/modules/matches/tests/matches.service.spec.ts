import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { IdentityType, IntentType, MatchStatus } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { BlocksService } from '@modules/blocks/blocks.service';

import { MatchNotFoundException } from '../application/exceptions';
import { MatchesService } from '../matches.service';

describe('MatchesService', () => {
  let service: MatchesService;
  let prisma: MockPrismaService;
  let identityCryptoServiceMock: {
    decryptPublicValue: jest.Mock;
  };
  let blocksServiceMock: {
    isBlocked: jest.Mock;
    getBlockedPartnerIds: jest.Mock;
  };

  const currentUserId = 'user-id-123';
  const otherUserId = 'other-user-id';
  const matchId = 'match-id-123';

  const mockTargetIdentityPhone = {
    id: 'identity-phone-1',
    type: IdentityType.PHONE,
    publicValueCiphertext: 'cipher-phone',
    publicValueIv: 'iv-phone',
    publicValueTag: 'tag-phone',
    publicValueWrappedKey: 'key-phone',
    publicValueKeyId: 'key-id-phone',
  };

  const mockTargetIdentityInstagram = {
    id: 'identity-ig-1',
    type: IdentityType.INSTAGRAM,
    publicValueCiphertext: 'cipher-ig',
    publicValueIv: 'iv-ig',
    publicValueTag: 'tag-ig',
    publicValueWrappedKey: 'key-ig',
    publicValueKeyId: 'key-id-ig',
  };

  const mockMatchDataUserOne = {
    id: matchId,
    status: MatchStatus.ACTIVE,
    matchedAt: DateUtil.now(),
    intentOne: IntentType.CASUAL,
    intentTwo: IntentType.CASUAL,
    userOneId: currentUserId,
    userTwoId: otherUserId,
    userOneAcknowledgedAt: null,
    userTwoAcknowledgedAt: null,
    userOne: {
      id: currentUserId,
      profile: {
        firstName: 'enc:v1:key:iv:tag:wrapped:John',
        lastName: 'enc:v1:key:iv:tag:wrapped:Doe',
        gender: null,
      },
    },
    userTwo: {
      id: otherUserId,
      profile: {
        firstName: 'enc:v1:key:iv:tag:wrapped:Jane',
        lastName: 'enc:v1:key:iv:tag:wrapped:Smith',
        gender: null,
      },
    },
    likeOne: {
      label: null,
      targetIdentity: null,
    },
    likeTwo: {
      label: null,
      targetIdentity: null,
    },
  };

  const mockMatchDataUserTwo = {
    ...mockMatchDataUserOne,
    userOneId: otherUserId,
    userTwoId: currentUserId,
    userOne: {
      id: otherUserId,
      profile: {
        firstName: 'enc:v1:key:iv:tag:wrapped:Jane',
        lastName: 'enc:v1:key:iv:tag:wrapped:Smith',
        gender: null,
      },
    },
    userTwo: {
      id: currentUserId,
      profile: {
        firstName: 'enc:v1:key:iv:tag:wrapped:John',
        lastName: 'enc:v1:key:iv:tag:wrapped:Doe',
        gender: null,
      },
    },
  };

  const expectedResponseDataUserOne = {
    id: matchId,
    status: MatchStatus.ACTIVE,
    matchedAt: mockMatchDataUserOne.matchedAt,
    isAcknowledged: false,
    acknowledgedAt: null,
    myIntent: IntentType.CASUAL,
    theirIntent: IntentType.CASUAL,
    me: {
      id: currentUserId,
      firstName: 'enc:v1:key:iv:tag:wrapped:John',
      lastName: 'enc:v1:key:iv:tag:wrapped:Doe',
      gender: null,
    },
    otherUser: {
      id: otherUserId,
      firstName: 'enc:v1:key:iv:tag:wrapped:Jane',
      lastName: 'enc:v1:key:iv:tag:wrapped:Smith',
      gender: null,
      label: null,
    },
  };

  const expectedResponseDataUserTwo = {
    id: matchId,
    status: MatchStatus.ACTIVE,
    matchedAt: mockMatchDataUserTwo.matchedAt,
    isAcknowledged: false,
    acknowledgedAt: null,
    myIntent: IntentType.CASUAL,
    theirIntent: IntentType.CASUAL,
    me: {
      id: currentUserId,
      firstName: 'enc:v1:key:iv:tag:wrapped:John',
      lastName: 'enc:v1:key:iv:tag:wrapped:Doe',
      gender: null,
    },
    otherUser: {
      id: otherUserId,
      firstName: 'enc:v1:key:iv:tag:wrapped:Jane',
      lastName: 'enc:v1:key:iv:tag:wrapped:Smith',
      gender: null,
      label: null,
    },
  };

  const expectedPrismaSelect = {
    id: true,
    status: true,
    matchedAt: true,
    intentOne: true,
    intentTwo: true,
    userOneId: true,
    userTwoId: true,
    userOneAcknowledgedAt: true,
    userTwoAcknowledgedAt: true,
    userOne: {
      select: {
        id: true,
        profile: {
          select: {
            firstName: true,
            lastName: true,
            gender: true,
          },
        },
      },
    },
    userTwo: {
      select: {
        id: true,
        profile: {
          select: {
            firstName: true,
            lastName: true,
            gender: true,
          },
        },
      },
    },
    likeOne: {
      select: {
        label: true,
        targetIdentity: {
          select: {
            id: true,
            type: true,
            publicValueCiphertext: true,
            publicValueIv: true,
            publicValueTag: true,
            publicValueWrappedKey: true,
            publicValueKeyId: true,
          },
        },
      },
    },
    likeTwo: {
      select: {
        label: true,
        targetIdentity: {
          select: {
            id: true,
            type: true,
            publicValueCiphertext: true,
            publicValueIv: true,
            publicValueTag: true,
            publicValueWrappedKey: true,
            publicValueKeyId: true,
          },
        },
      },
    },
  };

  beforeEach(async () => {
    identityCryptoServiceMock = {
      decryptPublicValue: jest.fn(),
    };

    blocksServiceMock = {
      isBlocked: jest.fn().mockResolvedValue(false),
      getBlockedPartnerIds: jest.fn().mockResolvedValue([]),
    };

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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        MatchesService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: IdentityCryptoService, useValue: identityCryptoServiceMock },
        { provide: BlocksService, useValue: blocksServiceMock },
      ],
    }).compile();

    service = module.get<MatchesService>(MatchesService);
    prisma = module.get(PrismaService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findAllForUser', () => {
    it('should return matched response dtos when user is userOne', async () => {
      // Arrange
      prisma.match.findMany.mockResolvedValue([
        mockMatchDataUserOne,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(prisma.match.count).toHaveBeenCalledWith({
        where: {
          OR: [{ userOneId: currentUserId }, { userTwoId: currentUserId }],
          status: MatchStatus.ACTIVE,
          deletedAt: null,
          userOne: { deletedAt: null },
          userTwo: { deletedAt: null },
        },
      });
      expect(prisma.match.findMany).toHaveBeenCalledWith({
        where: {
          OR: [{ userOneId: currentUserId }, { userTwoId: currentUserId }],
          status: MatchStatus.ACTIVE,
          deletedAt: null,
          userOne: { deletedAt: null },
          userTwo: { deletedAt: null },
        },
        orderBy: {
          matchedAt: 'desc',
        },
        skip: 0,
        take: 20,
        select: expectedPrismaSelect,
      });
      expect(result).toEqual({
        data: [expectedResponseDataUserOne],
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

    it('should return matched response dtos when user is userTwo', async () => {
      // Arrange
      prisma.match.findMany.mockResolvedValue([
        mockMatchDataUserTwo,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(result).toEqual({
        data: [expectedResponseDataUserTwo],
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

    it('should return explicit like label when caller has set a label', async () => {
      // Arrange
      const matchWithExplicitLabel = {
        ...mockMatchDataUserOne,
        likeOne: {
          label: 'enc:v1:explicit-label-ciphertext',
          targetIdentity: mockTargetIdentityPhone,
        },
      };
      prisma.match.findMany.mockResolvedValue([
        matchWithExplicitLabel,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert: identity decryption should NOT be called since explicit label exists
      expect(
        identityCryptoServiceMock.decryptPublicValue,
      ).not.toHaveBeenCalled();
      expect(result.data[0].otherUser.label).toBe(
        'enc:v1:explicit-label-ciphertext',
      );
    });

    it('should fallback to readable standard formatted phone number when label is null and target identity is PHONE', async () => {
      // Arrange
      const matchWithPhoneIdentity = {
        ...mockMatchDataUserOne,
        likeOne: {
          label: null,
          targetIdentity: mockTargetIdentityPhone,
        },
      };
      prisma.match.findMany.mockResolvedValue([
        matchWithPhoneIdentity,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValue(
        '919876543210',
      );

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(identityCryptoServiceMock.decryptPublicValue).toHaveBeenCalledWith(
        {
          publicValueCiphertext: mockTargetIdentityPhone.publicValueCiphertext,
          publicValueIv: mockTargetIdentityPhone.publicValueIv,
          publicValueTag: mockTargetIdentityPhone.publicValueTag,
          publicValueWrappedKey: mockTargetIdentityPhone.publicValueWrappedKey,
          publicValueKeyId: mockTargetIdentityPhone.publicValueKeyId,
        },
      );
      expect(result.data[0].otherUser.label).toBe('+91 98765 43210');
    });

    it('should fallback to Instagram handle when label is null and target identity is INSTAGRAM', async () => {
      // Arrange
      const matchWithInstagramIdentity = {
        ...mockMatchDataUserOne,
        likeOne: {
          label: null,
          targetIdentity: mockTargetIdentityInstagram,
        },
      };
      prisma.match.findMany.mockResolvedValue([
        matchWithInstagramIdentity,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValue(
        'sarah_smith',
      );

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(result.data[0].otherUser.label).toBe('sarah_smith');
    });

    it('should fallback to identity value when user is userTwo and label is null', async () => {
      // Arrange: current user is userTwo, so caller's like is likeTwo
      const matchWhereUserIsTwo = {
        ...mockMatchDataUserTwo,
        likeTwo: {
          label: null,
          targetIdentity: mockTargetIdentityInstagram,
        },
      };
      prisma.match.findMany.mockResolvedValue([
        matchWhereUserIsTwo,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValue(
        'jane_doe',
      );

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert
      expect(result.data[0].otherUser.label).toBe('jane_doe');
    });

    it('should return null when target identity decryption throws an error', async () => {
      // Arrange
      const matchWithCorruptIdentity = {
        ...mockMatchDataUserOne,
        likeOne: {
          label: null,
          targetIdentity: mockTargetIdentityPhone,
        },
      };
      prisma.match.findMany.mockResolvedValue([
        matchWithCorruptIdentity,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(1);
      identityCryptoServiceMock.decryptPublicValue.mockRejectedValue(
        new Error('KMS unwrapping failed'),
      );

      // Act
      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      // Assert: graceful degradation returns null instead of throwing
      expect(result.data[0].otherUser.label).toBeNull();
    });

    it('should map matches with bounded concurrency and preserve result ordering', async () => {
      const match1 = {
        ...mockMatchDataUserOne,
        id: 'match-1',
        likeOne: { label: 'Label 1', targetIdentity: mockTargetIdentityPhone },
      };
      const match2 = {
        ...mockMatchDataUserOne,
        id: 'match-2',
        likeOne: { label: 'Label 2', targetIdentity: mockTargetIdentityPhone },
      };
      const match3 = {
        ...mockMatchDataUserOne,
        id: 'match-3',
        likeOne: { label: null, targetIdentity: mockTargetIdentityPhone },
      };

      prisma.match.findMany.mockResolvedValue([
        match1,
        match2,
        match3,
      ] as unknown as Awaited<ReturnType<typeof prisma.match.findMany>>);
      prisma.match.count.mockResolvedValue(3);
      identityCryptoServiceMock.decryptPublicValue.mockResolvedValue(
        '+1 555 123 4567',
      );

      const result = await service.findAllForUser(currentUserId, {
        page: 1,
        limit: 20,
      });

      expect(result.data).toHaveLength(3);
      expect(result.data[0].id).toBe('match-1');
      expect(result.data[0].otherUser.label).toBe('Label 1');
      expect(result.data[1].id).toBe('match-2');
      expect(result.data[1].otherUser.label).toBe('Label 2');
      expect(result.data[2].id).toBe('match-3');
      expect(result.data[2].otherUser.label).toBe('+1 555 123 4567');
    });

    it('should exclude blocked partner IDs from findAllForUser filter', async () => {
      blocksServiceMock.getBlockedPartnerIds.mockResolvedValueOnce([
        otherUserId,
      ]);
      prisma.match.findMany.mockResolvedValue([]);
      prisma.match.count.mockResolvedValue(0);

      await service.findAllForUser(currentUserId, { page: 1, limit: 20 });

      expect(prisma.match.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          userOneId: { notIn: [otherUserId] },
          userTwoId: { notIn: [otherUserId] },
        }),
      });
    });
  });

  describe('findOneForUser', () => {
    it('should return match when user is userOne', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue(
        mockMatchDataUserOne as unknown as Awaited<
          ReturnType<typeof prisma.match.findFirst>
        >,
      );

      // Act
      const result = await service.findOneForUser(matchId, currentUserId);

      // Assert
      expect(prisma.match.findFirst).toHaveBeenCalledWith({
        where: {
          id: matchId,
          OR: [{ userOneId: currentUserId }, { userTwoId: currentUserId }],
          status: { not: MatchStatus.BLOCKED },
          deletedAt: null,
          userOne: { deletedAt: null },
          userTwo: { deletedAt: null },
        },
        select: expectedPrismaSelect,
      });
      expect(result).toEqual(expectedResponseDataUserOne);
    });

    it('should throw MatchNotFoundException if an active block exists between participants', async () => {
      prisma.match.findFirst.mockResolvedValue(
        mockMatchDataUserOne as unknown as Awaited<
          ReturnType<typeof prisma.match.findFirst>
        >,
      );
      blocksServiceMock.isBlocked.mockResolvedValueOnce(true);

      await expect(
        service.findOneForUser(matchId, currentUserId),
      ).rejects.toThrow(new MatchNotFoundException('Match not found'));
    });

    it('should throw NotFoundException if match does not exist', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.findOneForUser(matchId, currentUserId),
      ).rejects.toThrow(new MatchNotFoundException('Match not found'));
    });
  });

  describe('unmatch', () => {
    const likeOneId = 'like-one-id';
    const likeTwoId = 'like-two-id';

    const mockMatchUserOneInitiates = {
      id: matchId,
      status: MatchStatus.ACTIVE,
      userOneId: currentUserId,
      userTwoId: otherUserId,
      likeOneId,
      likeTwoId,
    };

    const mockMatchUserTwoInitiates = {
      ...mockMatchUserOneInitiates,
      userOneId: otherUserId,
      userTwoId: currentUserId,
    };

    it('should WITHDRAW initiator like and VOID other-party like when initiator is userOne', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue(
        mockMatchUserOneInitiates as unknown as Awaited<
          ReturnType<typeof prisma.match.findFirst>
        >,
      );
      prisma.$transaction.mockResolvedValue([{}, {}, {}]);

      // Act
      const result = await service.unmatch(matchId, currentUserId);

      // Assert — correct select shape to retrieve likeOneId/likeTwoId/userOneId/userTwoId
      expect(prisma.match.findFirst).toHaveBeenCalledWith({
        where: {
          id: matchId,
          OR: [{ userOneId: currentUserId }, { userTwoId: currentUserId }],
          status: MatchStatus.ACTIVE,
          deletedAt: null,
        },
        select: {
          id: true,
          likeOneId: true,
          likeTwoId: true,
          userOneId: true,
          userTwoId: true,
        },
      });

      // Assert — single $transaction with 3 operations
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      // currentUserId === userOneId → initiatorLikeId = likeOneId → WITHDRAWN
      //                              otherLikeId     = likeTwoId  → VOIDED
      const [txArg] = (prisma.$transaction as jest.Mock).mock.calls[0];
      expect(txArg).toHaveLength(3);
      expect(result).toEqual({ success: true });
    });

    it('should WITHDRAW initiator like and VOID other-party like when initiator is userTwo', async () => {
      // Arrange — currentUserId is userTwo this time
      prisma.match.findFirst.mockResolvedValue(
        mockMatchUserTwoInitiates as unknown as Awaited<
          ReturnType<typeof prisma.match.findFirst>
        >,
      );
      prisma.$transaction.mockResolvedValue([{}, {}, {}]);

      // Act
      const result = await service.unmatch(matchId, currentUserId);

      // Assert — transaction still fires with 3 ops regardless of canonical ordering
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      // currentUserId === userTwoId → initiatorLikeId = likeTwoId → WITHDRAWN
      //                               otherLikeId     = likeOneId → VOIDED
      const [txArg] = (prisma.$transaction as jest.Mock).mock.calls[0];
      expect(txArg).toHaveLength(3);
      expect(result).toEqual({ success: true });
    });

    it('should throw NotFoundException if match not found or already inactive', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.unmatch(matchId, currentUserId)).rejects.toThrow(
        new MatchNotFoundException('Match not found or already inactive'),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('isIntentCompatible', () => {
    it('should return true if intentOne is OPEN', () => {
      expect(
        service.isIntentCompatible(IntentType.OPEN, IntentType.CASUAL),
      ).toBe(true);
      expect(
        service.isIntentCompatible(IntentType.OPEN, IntentType.RELATIONSHIP),
      ).toBe(true);
      expect(service.isIntentCompatible(IntentType.OPEN, IntentType.OPEN)).toBe(
        true,
      );
    });

    it('should return true if intentTwo is OPEN', () => {
      expect(
        service.isIntentCompatible(IntentType.CASUAL, IntentType.OPEN),
      ).toBe(true);
      expect(
        service.isIntentCompatible(IntentType.RELATIONSHIP, IntentType.OPEN),
      ).toBe(true);
    });

    it('should return true if both are RELATIONSHIP', () => {
      expect(
        service.isIntentCompatible(
          IntentType.RELATIONSHIP,
          IntentType.RELATIONSHIP,
        ),
      ).toBe(true);
    });

    it('should return true if both are CASUAL', () => {
      expect(
        service.isIntentCompatible(IntentType.CASUAL, IntentType.CASUAL),
      ).toBe(true);
    });

    it('should return false if incompatible', () => {
      expect(
        service.isIntentCompatible(IntentType.CASUAL, IntentType.RELATIONSHIP),
      ).toBe(false);
      expect(
        service.isIntentCompatible(IntentType.RELATIONSHIP, IntentType.CASUAL),
      ).toBe(false);
    });
  });

  describe('acknowledgeMatch', () => {
    it('should set userOneAcknowledgedAt when called by userOne without touching userTwoAcknowledgedAt', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue({
        id: matchId,
        userOneId: currentUserId,
        userTwoId: otherUserId,
        userOneAcknowledgedAt: null,
        userTwoAcknowledgedAt: null,
      } as any);
      prisma.match.updateMany.mockResolvedValue({ count: 1 } as any);

      // Act
      const result = await service.acknowledgeMatch(matchId, currentUserId);

      // Assert
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: {
          id: matchId,
          status: MatchStatus.ACTIVE,
          deletedAt: null,
          userOneAcknowledgedAt: null,
        },
        data: {
          userOneAcknowledgedAt: expect.any(Date),
        },
      });
      expect(result).toEqual({
        id: matchId,
        isAcknowledged: true,
        acknowledgedAt: expect.any(Date),
      });
    });

    it('should set userTwoAcknowledgedAt when called by userTwo without touching userOneAcknowledgedAt', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue({
        id: matchId,
        userOneId: otherUserId,
        userTwoId: currentUserId,
        userOneAcknowledgedAt: null,
        userTwoAcknowledgedAt: null,
      } as any);
      prisma.match.updateMany.mockResolvedValue({ count: 1 } as any);

      // Act
      const result = await service.acknowledgeMatch(matchId, currentUserId);

      // Assert
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: {
          id: matchId,
          status: MatchStatus.ACTIVE,
          deletedAt: null,
          userTwoAcknowledgedAt: null,
        },
        data: {
          userTwoAcknowledgedAt: expect.any(Date),
        },
      });
      expect(result).toEqual({
        id: matchId,
        isAcknowledged: true,
        acknowledgedAt: expect.any(Date),
      });
    });

    it('should be idempotent and return existing timestamp when already acknowledged', async () => {
      // Arrange
      const existingDate = new Date('2026-12-01T10:00:00Z');
      prisma.match.findFirst.mockResolvedValue({
        id: matchId,
        userOneId: currentUserId,
        userTwoId: otherUserId,
        userOneAcknowledgedAt: existingDate,
        userTwoAcknowledgedAt: null,
      } as any);

      // Act
      const result = await service.acknowledgeMatch(matchId, currentUserId);

      // Assert
      expect(prisma.match.updateMany).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: matchId,
        isAcknowledged: true,
        acknowledgedAt: existingDate,
      });
    });

    it('should return persisted timestamp when concurrent update wins the race', async () => {
      // Arrange
      const concurrentDate = new Date('2026-12-02T12:00:00Z');
      prisma.match.findFirst
        .mockResolvedValueOnce({
          id: matchId,
          userOneId: currentUserId,
          userTwoId: otherUserId,
          userOneAcknowledgedAt: null,
          userTwoAcknowledgedAt: null,
        } as any)
        .mockResolvedValueOnce({
          id: matchId,
          userOneAcknowledgedAt: concurrentDate,
          userTwoAcknowledgedAt: null,
        } as any);
      prisma.match.updateMany.mockResolvedValue({ count: 0 } as any);

      // Act
      const result = await service.acknowledgeMatch(matchId, currentUserId);

      // Assert
      expect(result).toEqual({
        id: matchId,
        isAcknowledged: true,
        acknowledgedAt: concurrentDate,
      });
      expect(prisma.match.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            userOne: { deletedAt: null },
            userTwo: { deletedAt: null },
          }),
        }),
      );
    });

    it('should throw MatchNotFoundException when match or participant is deleted before fallback read', async () => {
      // Arrange
      prisma.match.findFirst
        .mockResolvedValueOnce({
          id: matchId,
          userOneId: currentUserId,
          userTwoId: otherUserId,
          userOneAcknowledgedAt: null,
          userTwoAcknowledgedAt: null,
        } as any)
        .mockResolvedValueOnce(null);
      prisma.match.updateMany.mockResolvedValue({ count: 0 } as any);

      // Act & Assert
      await expect(
        service.acknowledgeMatch(matchId, currentUserId),
      ).rejects.toThrow(MatchNotFoundException);
    });

    it('should throw MatchNotFoundException when match is not found or user is not a participant', async () => {
      // Arrange
      prisma.match.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.acknowledgeMatch(matchId, currentUserId),
      ).rejects.toThrow(MatchNotFoundException);
      expect(prisma.match.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('per-user acknowledgment visibility in responses', () => {
    it('should expose isAcknowledged=false for userTwo even when userOne has acknowledged', async () => {
      // Arrange
      const userOneAckAt = new Date('2026-12-01T10:00:00Z');
      prisma.match.findFirst.mockResolvedValue({
        ...mockMatchDataUserTwo,
        userOneAcknowledgedAt: userOneAckAt,
        userTwoAcknowledgedAt: null,
      } as any);

      // Act
      const result = await service.findOneForUser(matchId, currentUserId);

      // Assert
      expect(result.isAcknowledged).toBe(false);
      expect(result.acknowledgedAt).toBeNull();
    });

    it('should expose isAcknowledged=true for userOne when userOneAcknowledgedAt is set', async () => {
      // Arrange
      const userOneAckAt = new Date('2026-12-01T10:00:00Z');
      prisma.match.findFirst.mockResolvedValue({
        ...mockMatchDataUserOne,
        userOneAcknowledgedAt: userOneAckAt,
        userTwoAcknowledgedAt: null,
      } as any);

      // Act
      const result = await service.findOneForUser(matchId, currentUserId);

      // Assert
      expect(result.isAcknowledged).toBe(true);
      expect(result.acknowledgedAt).toEqual(userOneAckAt);
    });
  });
});
