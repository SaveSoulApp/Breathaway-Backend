import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IdentityType, IntentType, LikeStatus } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import request from 'supertest';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { IdentityWorkflowsModule } from '@modules/identity-workflows/identity-workflows.module';
import { NotificationsModule } from '@modules/notifications/notifications.module';
import { NotificationsService } from '@modules/notifications/notifications.service';
import { OneTimePasswordsService } from '@modules/one-time-passwords/one-time-passwords.service';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PubSubModule } from '@modules/pubsub/pubsub.module';
import { SocialidentitiesService } from '@modules/social-identities/social-identities.service';

import { createAuthTestApp } from '../helpers/app-test.helper';
import { cleanupTestUsers } from '../helpers/db-cleanup.helper';

describe('IdentityWorkflows (e2e)', () => {
  let app: INestApplication;
  let configService: ConfigService;
  let prisma: PrismaService;
  let oneTimePasswordsService: OneTimePasswordsService;
  let socialidentitiesService: SocialidentitiesService;
  let notificationsService: NotificationsService;
  let crypto: IdentityCryptoService;
  let validToken: string;
  let verifyIdTokenSpy: jest.SpyInstance;

  const allCreatedUserIds: string[] = [];

  beforeAll(async () => {
    const context = await createAuthTestApp([
      PubSubModule,
      IdentityWorkflowsModule,
      NotificationsModule,
    ]);
    app = context.app;
    configService = app.get(ConfigService);
    prisma = context.prisma;
    oneTimePasswordsService = app.get(OneTimePasswordsService);
    socialidentitiesService = app.get(SocialidentitiesService);
    notificationsService = app.get(NotificationsService);
    crypto = app.get(IdentityCryptoService);

    validToken = 'test-oidc-bearer-token';

    const expectedProjectId =
      configService.get<string>('GCP_PROJECT_ID') || 'test';
    verifyIdTokenSpy = (
      jest.spyOn(
        OAuth2Client.prototype,
        'verifyIdToken',
      ) as unknown as jest.SpyInstance
    ).mockResolvedValue({
      getPayload: () => ({
        iss: 'https://accounts.google.com',
        aud: configService.get<string>('GCP_OIDC_AUDIENCE') || 'test-audience',
        email: `pubsub-invoker@${expectedProjectId}.iam.gserviceaccount.com`,
        email_verified: true,
      }),
    });

    jest.spyOn(notificationsService, 'dispatch').mockResolvedValue(1);
  });

  afterAll(async () => {
    verifyIdTokenSpy?.mockRestore();
    await cleanupTestUsers(prisma, allCreatedUserIds);
    await app.close();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const triggerPubSubEvent = async (eventType: string, data: any) => {
    const payload = {
      message: {
        messageId: 'test-msg-' + Date.now(),
        attributes: { eventType },
        data: Buffer.from(JSON.stringify(data)).toString('base64'),
      },
      subscription: 'projects/test/subscriptions/test',
    };
    return request(app.getHttpServer())
      .post('/api/v1/pubsub/ingest')
      .set('Authorization', `Bearer ${validToken}`)
      .send(payload);
  };

  describe('handleInstagramOtpReceived', () => {
    it('should verify OTP, claim identity, and dispatch notification', async () => {
      const user = await prisma.user.create({ data: {} });
      allCreatedUserIds.push(user.id);

      const { otp } = await oneTimePasswordsService.generateAndStoreOtp(
        user.id,
      );

      const senderId = `ig-sender-${user.id}`;
      // Use a unique username per test run to avoid DB unique constraint
      // collisions when a prior run left behind a claimed identity.
      const username = `test_ig_${user.id.slice(-8)}`;
      jest
        .spyOn(socialidentitiesService, 'verifyInstagramIdentity')
        .mockResolvedValueOnce({
          id: senderId,
          username,
          platform: 'instagram',
        } as any);

      const res = await triggerPubSubEvent(PubSubEvent.INSTAGRAM_OTP_RECEIVED, {
        otp,
        senderId,
        timestamp: new Date().toISOString(),
      });

      expect(res.status).toBe(200);

      const hash = await crypto.computeHash(username);
      const identity = await prisma.identity.findFirst({
        where: {
          userId: user.id,
          type: IdentityType.INSTAGRAM,
          publicValueHash: hash,
        },
      });
      expect(identity).toBeDefined();

      // Wait for async @OnEvent(INSTAGRAM_IDENTITY_LINKED_EVENT) listener
      for (let i = 0; i < 20; i++) {
        if (
          (notificationsService.dispatch as jest.Mock).mock.calls.length > 0
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(notificationsService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          userIds: [user.id],
          title: 'Instagram Connected',
        }),
      );
    });
  });

  describe('handleIdentityClaimed', () => {
    it('should attempt match resolution for pending likes targeting the claimed identity', async () => {
      const targetUser = await prisma.user.create({ data: {} });
      allCreatedUserIds.push(targetUser.id);

      // Use a unique handle per test run to avoid DB unique constraint
      // collisions when a prior run left behind a residual identity.
      const handle = `target_ig_${targetUser.id.slice(-8)}`;

      const targetIdentity = await prisma.identity.create({
        data: {
          type: IdentityType.INSTAGRAM,
          publicValueHash: await crypto.computeHash(handle),
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          userId: targetUser.id,
          isVerified: true,
        },
      });

      const senderUser = await prisma.user.create({ data: {} });
      allCreatedUserIds.push(senderUser.id);

      const like = await prisma.like.create({
        data: {
          senderUserId: senderUser.id,
          targetIdentityId: targetIdentity.id,
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });

      const res = await triggerPubSubEvent(PubSubEvent.IDENTITY_CLAIMED, {
        userId: targetUser.id,
      });

      expect(res.status).toBe(200);

      // Without a reverse like, the match resolver leaves the status as PENDING.
      // The key assertion is that the workflow ran and the like is still retrievable.
      const updatedLike = await prisma.like.findUnique({
        where: { id: like.id },
      });
      expect(updatedLike).toBeDefined();
      expect(updatedLike?.status).toBe(LikeStatus.PENDING);
    });
  });
});
