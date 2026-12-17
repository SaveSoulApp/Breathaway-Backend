import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  Identity,
  IdentityType,
  IntentType,
  Like,
  LikeStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  MockPrismaService,
  createPrismaMock,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { IdentityAlreadyClaimedException } from '@modules/identities/application/exceptions';
import { IdentitiesService } from '@modules/identities/identities.service';
import { InstagramService } from '@modules/instagram/instagram.service';
import { MatchResolverService } from '@modules/match-resolver/match-resolver.service';
import { NotificationsService } from '@modules/notifications/notifications.service';
import { OneTimePasswordsService } from '@modules/one-time-passwords/one-time-passwords.service';
import { SocialIdentityResponseDto } from '@modules/social-identities/dto/response/social-identity.response.dto';
import { SocialidentitiesService } from '@modules/social-identities/social-identities.service';

import { IdentityWorkflowsService } from '../identity-workflows.service';

describe('IdentityWorkflowsService', () => {
  let service: IdentityWorkflowsService;
  let prisma: MockPrismaService;
  let oneTimePasswordsService: jest.Mocked<OneTimePasswordsService>;
  let socialidentitiesService: jest.Mocked<SocialidentitiesService>;
  let identitiesService: jest.Mocked<IdentitiesService>;
  let instagramService: jest.Mocked<InstagramService>;
  let notificationsService: jest.Mocked<NotificationsService>;
  let matchResolverService: jest.Mocked<MatchResolverService>;
  let contextualLogger: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    info: jest.Mock;
    debug: jest.Mock;
    event: jest.Mock;
  };

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      event: jest.fn(),
    };

    const logger = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockOneTimePasswordsService = {
      verifyAndConsumeOtp: jest.fn(),
    };

    const mockSocialidentitiesService = {
      verifyInstagramIdentity: jest.fn(),
    };

    const mockIdentitiesService = {
      claimOrCreateIdentity: jest.fn(),
      getPendingInstagramHandle: jest.fn().mockResolvedValue(null),
      clearPendingInstagramHandle: jest.fn().mockResolvedValue(undefined),
    };

    const mockInstagramService = {
      sendDirectMessage: jest.fn().mockResolvedValue({
        recipientId: 'sender_1',
        messageId: 'mid_1',
      }),
    };

    const mockNotificationsService = {
      dispatch: jest.fn().mockResolvedValue(undefined),
    };

    const mockMatchResolverService = {
      resolveFromLike: jest.fn().mockResolvedValue(null),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        IdentityWorkflowsService,
        { provide: LoggerService, useValue: logger },
        { provide: PrismaService, useValue: createPrismaMock() },
        {
          provide: OneTimePasswordsService,
          useValue: mockOneTimePasswordsService,
        },
        {
          provide: SocialidentitiesService,
          useValue: mockSocialidentitiesService,
        },
        { provide: IdentitiesService, useValue: mockIdentitiesService },
        { provide: InstagramService, useValue: mockInstagramService },
        { provide: NotificationsService, useValue: mockNotificationsService },
        { provide: MatchResolverService, useValue: mockMatchResolverService },
      ],
    }).compile();

    service = module.get<IdentityWorkflowsService>(IdentityWorkflowsService);
    prisma = module.get(PrismaService);
    oneTimePasswordsService = module.get(OneTimePasswordsService);
    socialidentitiesService = module.get(SocialidentitiesService);
    identitiesService = module.get(IdentitiesService);
    instagramService = module.get(InstagramService);
    notificationsService = module.get(NotificationsService);
    matchResolverService = module.get(MatchResolverService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // handleInstagramOtpReceived
  // ---------------------------------------------------------------------------

  describe('handleInstagramOtpReceived', () => {
    const defaultData = {
      otp: '123456',
      senderId: 'sender_1',
      timestamp: '1234567890',
    };
    const defaultMessageId = 'msg_1';

    it('should successfully link an identity when OTP is valid and identity has a username', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'test_user',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.claimOrCreateIdentity.mockResolvedValue(
        {} as unknown as Identity,
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(contextualLogger.info).toHaveBeenCalledWith(
        'Received Instagram OTP event',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          step: 'init',
        }),
      );
      expect(oneTimePasswordsService.verifyAndConsumeOtp).toHaveBeenCalledWith(
        '123456',
      );
      expect(
        socialidentitiesService.verifyInstagramIdentity,
      ).toHaveBeenCalledWith(null, 'sender_1');
      expect(identitiesService.claimOrCreateIdentity).toHaveBeenCalledWith(
        IdentityType.INSTAGRAM,
        'test_user',
        'sender_1',
        'user_123',
      );
      expect(contextualLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.INSTAGRAM_IDENTITY_LINKED,
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
        }),
      );
      expect(instagramService.sendDirectMessage).toHaveBeenCalledWith(
        'sender_1',
        expect.stringContaining('@test_user'),
      );
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user_123'],
          title: 'Instagram Connected',
        }),
      );
    });

    it('should link identity and clear pending handle when expected handle matches the verified username', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'JohnDoe',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.getPendingInstagramHandle.mockResolvedValue('@johndoe');
      identitiesService.claimOrCreateIdentity.mockResolvedValue(
        {} as unknown as Identity,
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        socialidentitiesService.verifyInstagramIdentity,
      ).toHaveBeenCalledWith(null, 'sender_1');
      expect(
        identitiesService.clearPendingInstagramHandle,
      ).toHaveBeenCalledWith('user_123');
      expect(identitiesService.claimOrCreateIdentity).toHaveBeenCalledWith(
        IdentityType.INSTAGRAM,
        'JohnDoe',
        'sender_1',
        'user_123',
      );
      expect(instagramService.sendDirectMessage).toHaveBeenCalledWith(
        'sender_1',
        expect.stringContaining('@JohnDoe'),
      );
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user_123'],
          title: 'Instagram Connected',
        }),
      );
    });

    it('should warn, clear pending handle, and not link identity when expected handle does not match verified username', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'actual_user',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.getPendingInstagramHandle.mockResolvedValue(
        'wrong_user',
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(
        identitiesService.clearPendingInstagramHandle,
      ).toHaveBeenCalledWith('user_123');
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Instagram handle mismatch between pending intent and DM sender',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
          step: 'handle_mismatch',
          expected: 'wrong_user',
          actual: 'actual_user',
        }),
      );
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user_123'],
          title: 'Instagram Verification Failed',
        }),
      );
      expect(instagramService.sendDirectMessage).not.toHaveBeenCalled();
    });

    it('should notify user via push and DM when Instagram handle is already claimed by another account', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'taken_user',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.getPendingInstagramHandle.mockResolvedValue(
        'taken_user',
      );
      identitiesService.claimOrCreateIdentity.mockRejectedValue(
        new IdentityAlreadyClaimedException(),
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        identitiesService.clearPendingInstagramHandle,
      ).toHaveBeenCalledWith('user_123');
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Instagram handle already verified by another account',
        expect.objectContaining({
          userId: 'user_123',
          step: 'claim_identity_conflict',
        }),
      );
      expect(instagramService.sendDirectMessage).toHaveBeenCalledWith(
        'sender_1',
        'The Instagram account @taken_user is already linked to another Breathaway account.',
      );
      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: ['user_123'],
          title: 'Instagram Verification Failed',
        }),
      );
    });

    it('should not clear pending Instagram handle if claimOrCreateIdentity fails with a transient error', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'JohnDoe',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.getPendingInstagramHandle.mockResolvedValue('JohnDoe');
      identitiesService.claimOrCreateIdentity.mockRejectedValue(
        new Error('Database connection lost'),
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        identitiesService.clearPendingInstagramHandle,
      ).not.toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Error during OTP verification flow',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          step: 'verify_otp',
        }),
      );
    });

    it('should not consume OTP if Instagram identity verification fails', async () => {
      const error = new Error('Instagram Graph API failure');
      socialidentitiesService.verifyInstagramIdentity.mockRejectedValue(error);

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        socialidentitiesService.verifyInstagramIdentity,
      ).toHaveBeenCalledWith(null, 'sender_1');
      expect(
        oneTimePasswordsService.verifyAndConsumeOtp,
      ).not.toHaveBeenCalled();
      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Error during OTP verification flow',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          step: 'verify_otp',
        }),
      );
    });

    it('should warn when the instagram identity has no username', async () => {
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: null,
      } as unknown as SocialIdentityResponseDto);

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(instagramService.sendDirectMessage).not.toHaveBeenCalled();
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Could not extract a valid username from Instagram identity payload',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
          step: 'claim_identity',
        }),
      );
    });

    it('should catch and log errors during the flow', async () => {
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'test_user',
      } as unknown as SocialIdentityResponseDto);
      const error = new Error('OTP verification failed');
      oneTimePasswordsService.verifyAndConsumeOtp.mockRejectedValue(error);

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        socialidentitiesService.verifyInstagramIdentity,
      ).toHaveBeenCalledWith(null, 'sender_1');
      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Error during OTP verification flow',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          step: 'verify_otp',
          err: expect.objectContaining({ message: 'OTP verification failed' }),
        }),
      );
    });

    it('should handle non-Error objects thrown during the flow', async () => {
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'test_user',
      } as unknown as SocialIdentityResponseDto);
      oneTimePasswordsService.verifyAndConsumeOtp.mockRejectedValue(
        'String error',
      );

      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      expect(
        socialidentitiesService.verifyInstagramIdentity,
      ).toHaveBeenCalledWith(null, 'sender_1');
      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalled();
    });

    it('should silently log when notification dispatch fails after identity is linked', async () => {
      // Arrange
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'test_user',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.claimOrCreateIdentity.mockResolvedValue(
        {} as unknown as Identity,
      );
      const dispatchError = new Error('Push service unavailable');
      notificationsService.dispatch.mockRejectedValue(dispatchError);

      // Act — must not throw
      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      // Allow the fire-and-forget .catch() to run
      await Promise.resolve();

      // Assert — identity still linked, error logged via .catch
      expect(identitiesService.claimOrCreateIdentity).toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to dispatch identity claimed notification',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
          step: 'notify',
          err: expect.objectContaining({ message: dispatchError.message }),
        }),
      );
    });

    it('should silently log when sendDirectMessage fails after identity is linked', async () => {
      // Arrange
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: 'test_user',
      } as unknown as SocialIdentityResponseDto);
      identitiesService.claimOrCreateIdentity.mockResolvedValue(
        {} as unknown as Identity,
      );
      const dmError = new Error('Instagram API unavailable');
      instagramService.sendDirectMessage.mockRejectedValue(dmError);

      // Act — must not throw
      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      // Allow the fire-and-forget .catch() to run
      await Promise.resolve();

      // Assert — identity still linked, error logged via .catch
      expect(identitiesService.claimOrCreateIdentity).toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Failed to send Instagram verification confirmation DM',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
          step: 'send_instagram_reply',
          err: expect.objectContaining({ message: dmError.message }),
        }),
      );
    });

    it('should warn and skip linking when username is an empty string (falsy)', async () => {
      // Arrange — empty string is falsy, so if (username) is false
      oneTimePasswordsService.verifyAndConsumeOtp.mockResolvedValue('user_123');
      socialidentitiesService.verifyInstagramIdentity.mockResolvedValue({
        username: '',
      } as unknown as SocialIdentityResponseDto);

      // Act
      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      // Assert
      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(notificationsService.dispatch).not.toHaveBeenCalled();
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Could not extract a valid username from Instagram identity payload',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: 'sender_1',
          userId: 'user_123',
          step: 'claim_identity',
        }),
      );
    });

    it('should catch errors thrown by verifyInstagramIdentity before OTP is consumed', async () => {
      // Arrange
      const socialError = new Error('Instagram API error');
      socialidentitiesService.verifyInstagramIdentity.mockRejectedValue(
        socialError,
      );

      // Act
      await service.handleInstagramOtpReceived(defaultData, defaultMessageId);

      // Assert
      expect(
        oneTimePasswordsService.verifyAndConsumeOtp,
      ).not.toHaveBeenCalled();
      expect(identitiesService.claimOrCreateIdentity).not.toHaveBeenCalled();
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Error during OTP verification flow',
        expect.objectContaining({
          messageId: 'msg_1',
          senderId: defaultData.senderId,
          step: 'verify_otp',
          err: expect.objectContaining({ message: socialError.message }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // handleIdentityClaimed
  // ---------------------------------------------------------------------------

  describe('handleIdentityClaimed', () => {
    const userId = 'user_abc';
    const messageId = 'msg_claim_1';
    const identityId = 'identity_xyz';

    it('should skip all processing when the user has no active identities', async () => {
      prisma.identity.findMany.mockResolvedValue([] as unknown as Identity[]);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(prisma.identity.findMany).toHaveBeenCalledWith({
        where: { userId, deletedAt: null },
        select: { id: true },
      });
      // No likes queried or resolved when the user has no active identities
      expect(prisma.like.updateMany).not.toHaveBeenCalled();
      expect(prisma.like.findMany).not.toHaveBeenCalled();
      expect(matchResolverService.resolveFromLike).not.toHaveBeenCalled();
      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'No active identities found, skipping match resolution',
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
          step: 'resolve_likes',
        }),
      );
    });

    it('should query actionable likes scoped to the user identities without targetUserId filter', async () => {
      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue([] as unknown as Like[]);

      await service.handleIdentityClaimed({ userId }, messageId);

      // Ownership is resolved via live join; no updateMany call is expected
      expect(prisma.like.updateMany).not.toHaveBeenCalled();

      // Resolution query filters only on targetIdentityId (no targetUserId) and uses ACTIVE_LIKE_FILTER
      expect(prisma.like.findMany).toHaveBeenCalledWith({
        where: {
          targetIdentityId: { in: [identityId] },
          status: LikeStatus.PENDING,
          deletedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
        },
        select: {
          id: true,
          senderUserId: true,
          targetIdentityId: true,
          intent: true,
          status: true,
          targetIdentity: { select: { userId: true, isVerified: true } },
        },
      });
    });

    it('should run match resolution for PENDING non-expired non-deleted likes', async () => {
      const pendingLike = {
        id: 'like_1',
        senderUserId: 'user_sender',
        targetIdentityId: identityId,
        intent: IntentType.OPEN,
        status: LikeStatus.PENDING,
        targetIdentity: { userId },
      };

      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue([
        pendingLike,
      ] as unknown as Like[]);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(matchResolverService.resolveFromLike).toHaveBeenCalledTimes(1);
      expect(matchResolverService.resolveFromLike).toHaveBeenCalledWith(
        pendingLike,
      );
      expect(contextualLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.MATCH_RESOLUTION_COMPLETED,
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
        }),
      );
    });

    it('should resolve permanent likes with null expiresAt (Scenario 3 deferred verification)', async () => {
      const permanentLike = {
        id: 'like_perm_1',
        senderUserId: 'user_a',
        targetIdentityId: identityId,
        intent: IntentType.OPEN,
        status: LikeStatus.PENDING,
        expiresAt: null,
        targetIdentity: { userId },
      };

      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue([
        permanentLike,
      ] as unknown as Like[]);
      matchResolverService.resolveFromLike.mockResolvedValue(null);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(matchResolverService.resolveFromLike).toHaveBeenCalledTimes(1);
      expect(matchResolverService.resolveFromLike).toHaveBeenCalledWith(
        permanentLike,
      );
      expect(contextualLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.MATCH_RESOLUTION_COMPLETED,
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
        }),
      );
    });

    it('should continue resolving remaining likes when one resolution fails', async () => {
      const likes = [
        {
          id: 'like_1',
          senderUserId: 'user_a',
          targetIdentityId: identityId,
          intent: IntentType.OPEN,
          status: LikeStatus.PENDING,
          targetIdentity: { userId },
        },
        {
          id: 'like_2',
          senderUserId: 'user_b',
          targetIdentityId: identityId,
          intent: IntentType.OPEN,
          status: LikeStatus.PENDING,
          targetIdentity: { userId },
        },
      ];

      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue(likes as unknown as Like[]);

      // First like resolution fails, second succeeds
      matchResolverService.resolveFromLike
        .mockRejectedValueOnce(new Error('resolution error'))
        .mockResolvedValueOnce(null);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(matchResolverService.resolveFromLike).toHaveBeenCalledTimes(2);
      // Error logged for the failing like
      expect(contextualLogger.error).toHaveBeenCalledWith(
        'resolveFromLike failed for Like',
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
          likeId: 'like_1',
          step: 'resolve_likes',
          err: expect.objectContaining({ message: 'resolution error' }),
        }),
      );
      // Final completion log still emitted
      expect(contextualLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.MATCH_RESOLUTION_COMPLETED,
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
        }),
      );
    });

    it('should include all identity IDs when the user has multiple active identities', async () => {
      const secondIdentityId = 'identity_yyy';

      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
        { id: secondIdentityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue([] as unknown as Like[]);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(prisma.like.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            targetIdentityId: { in: [identityId, secondIdentityId] },
          }),
        }),
      );
    });

    it('should resolve all actionable likes and emit completion log when all succeed', async () => {
      const likes = [
        {
          id: 'like_a',
          senderUserId: 'user_x',
          targetIdentityId: identityId,
          intent: IntentType.OPEN,
          status: LikeStatus.PENDING,
          targetIdentity: { userId },
        },
        {
          id: 'like_b',
          senderUserId: 'user_y',
          targetIdentityId: identityId,
          intent: IntentType.OPEN,
          status: LikeStatus.PENDING,
          targetIdentity: { userId },
        },
      ];

      prisma.identity.findMany.mockResolvedValue([
        { id: identityId },
      ] as unknown as Identity[]);
      prisma.like.findMany.mockResolvedValue(likes as unknown as Like[]);
      matchResolverService.resolveFromLike.mockResolvedValue(null);

      await service.handleIdentityClaimed({ userId }, messageId);

      expect(matchResolverService.resolveFromLike).toHaveBeenCalledTimes(2);
      expect(contextualLogger.error).not.toHaveBeenCalled();
      expect(contextualLogger.event).toHaveBeenCalledWith(
        LOG_EVENT.MATCH_RESOLUTION_COMPLETED,
        expect.objectContaining({
          messageId: 'msg_claim_1',
          userId: 'user_abc',
        }),
      );
    });
  });
});
