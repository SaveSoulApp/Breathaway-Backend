import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '@infrastructure/database/prisma.service';
import { SocialIdentitiesModule } from '@modules/social-identities/social-identities.module';

import {
  AppTestContext,
  buildAdminAuthHeader,
  createAuthTestApp,
} from '../helpers/app-test.helper';
import { cleanupTestUsers } from '../helpers/db-cleanup.helper';
import { authedRequest } from '../helpers/request.helper';

describe('SocialIdentitiesController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let configService: ConfigService;
  let mockHttpClient: AppTestContext['mockHttpClient'];
  let adminAuthHeader: string;

  const allCreatedUserIds: string[] = [];

  beforeAll(async () => {
    const context = await createAuthTestApp([SocialIdentitiesModule]);
    app = context.app;
    prisma = context.prisma;
    configService = app.get(ConfigService);
    mockHttpClient = context.mockHttpClient;

    adminAuthHeader = buildAdminAuthHeader();
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, allCreatedUserIds);
    await app.close();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /api/v1/social-identities/verify/instagram', () => {
    it('should verify a valid instagram identity with admin credentials', async () => {
      // Arrange
      mockHttpClient.get.mockResolvedValueOnce({
        status: 200,
        data: {
          id: '17841400000000000',
          name: 'Test User',
          username: 'testuser',
          profile_pic: 'https://example.com/pic.jpg',
          is_verified_user: true,
          follower_count: 1000,
          is_user_follow_business: false,
          is_business_follow_user: false,
        },
      });

      // Act
      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .set('authorization', adminAuthHeader)
        .send({ instagramId: '17841400000000000' });

      // Assert
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: '17841400000000000',
        name: 'Test User',
        username: 'testuser',
        profilePic: 'https://example.com/pic.jpg',
        isVerifiedUser: true,
        followerCount: 1000,
        isUserFollowBusiness: false,
        isBusinessFollowUser: false,
        platform: 'instagram',
      });
    });

    it('should reject unauthorized requests when admin auth is missing (401)', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .send({ instagramId: '17841400000000000' });

      expect(res.status).toBe(401);
    });

    it('should reject non-numeric or parameter injection instagramId (400)', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .set('authorization', adminAuthHeader)
        .send({ instagramId: 'foo?bar=1' });

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain(
        'instagramId must be a numeric string',
      );
    });

    it('should handle Instagram API errors gracefully', async () => {
      // Arrange
      mockHttpClient.get.mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            error: {
              message: 'Invalid user id',
            },
          },
        },
      });

      // Act
      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .set('authorization', adminAuthHeader)
        .send({ instagramId: '999999999' });

      // Assert
      expect(res.status).toBe(400);
      expect(res.body.detail).toContain('Instagram API Error: Invalid user id');
    });

    it('should throw InternalServerErrorException if INSTAGRAM_ACCESS_TOKEN is missing', async () => {
      const originalGet = configService.get.bind(configService);
      const configSpy = jest
        .spyOn(configService, 'get')
        .mockImplementation((key: string) => {
          if (key === 'INSTAGRAM_ACCESS_TOKEN') return undefined;
          return originalGet(key);
        });

      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .set('authorization', adminAuthHeader)
        .send({ instagramId: '17841400000000000' });

      expect(res.status).toBe(500);
      expect(res.body.detail).toBe(
        'Instagram verification is currently unavailable.',
      );

      // Restore only the specific mock
      configSpy.mockRestore();
    });

    it('should reject invalid payload without instagramId (400)', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/social-identities/verify/instagram')
        .set('authorization', adminAuthHeader)
        .send({});

      expect(res.status).toBe(400);
    });
  });
});
