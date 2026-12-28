import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import { PrismaService } from '@infrastructure/database/prisma.service';
import { ProfilesModule } from '@modules/profiles/profiles.module';

import { createAuthTestApp } from '../helpers/app-test.helper';
import { cleanupTestUsers } from '../helpers/db-cleanup.helper';
import {
  authedRequest,
  createTestSessionAndToken,
} from '../helpers/request.helper';

describe('ProfilesController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwtService: JwtService;
  let configService: ConfigService;

  const allCreatedUserIds: string[] = [];

  beforeAll(async () => {
    const context = await createAuthTestApp([ProfilesModule]);
    app = context.app;
    prisma = context.prisma;
    jwtService = app.get(JwtService);
    configService = app.get(ConfigService);
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, allCreatedUserIds);
    await app.close();
  });

  describe('Profile Endpoints', () => {
    let seededUserId: string;
    let validJwt: string;
    let secondUserId: string;
    let secondUserJwt: string;

    beforeAll(async () => {
      // Seed first user
      const user1 = await prisma.user.create({ data: {} });
      seededUserId = user1.id;
      allCreatedUserIds.push(user1.id);

      validJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user1.id,
      );

      // Seed second user
      const user2 = await prisma.user.create({ data: {} });
      secondUserId = user2.id;
      allCreatedUserIds.push(user2.id);

      secondUserJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user2.id,
      );
    });

    it('POST /api/v1/profiles - creates a new profile', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`)
        .send({
          firstName: 'John',
          lastName: 'Doe',
          dateOfBirth: '1990-01-01',
          gender: 'MALE',
        });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        firstName: 'John',
        lastName: 'Doe',
        gender: 'MALE',
        userId: seededUserId,
      });
    });

    it('POST /api/v1/profiles - conflicts when creating profile twice', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`)
        .send({
          firstName: 'Jane',
        });

      expect(res.status).toBe(409);
    });

    it('GET /api/v1/profiles - returns my profile', async () => {
      const res = await authedRequest(app)
        .get('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        firstName: 'John',
        lastName: 'Doe',
        gender: 'MALE',
        userId: seededUserId,
      });
    });

    it('GET /api/v1/profiles/:id - returns 404 since public profile lookup is disabled (SEC-04)', async () => {
      // First get the profile to know its ID
      const myProfileRes = await authedRequest(app)
        .get('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`);

      const profileId = myProfileRes.body.id;

      const res = await authedRequest(app)
        .get(`/api/v1/profiles/${profileId}`)
        .set('authorization', `Bearer ${validJwt}`);

      expect(res.status).toBe(404);
    });

    it('PUT /api/v1/profiles - fully updates profile', async () => {
      const res = await authedRequest(app)
        .put('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`)
        .send({
          firstName: 'Johnny',
          lastName: 'Smith',
          dateOfBirth: '1995-05-05',
          gender: 'OTHER',
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        firstName: 'Johnny',
        lastName: 'Smith',
        gender: 'OTHER',
      });
    });

    it('PATCH /api/v1/profiles - partially updates profile', async () => {
      const res = await authedRequest(app)
        .patch('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`)
        .send({
          firstName: 'Jonathan',
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        firstName: 'Jonathan',
        lastName: 'Smith', // Should remain unchanged
      });
    });

    it('GET /api/v1/profiles - 404 if profile does not exist', async () => {
      const res = await authedRequest(app)
        .get('/api/v1/profiles')
        .set('authorization', `Bearer ${secondUserJwt}`);

      expect(res.status).toBe(404);
    });

    it('DELETE /api/v1/profiles - soft deletes the user account', async () => {
      // Warm Redis JWT cache via authenticated read before deletion
      const preDeleteRes = await authedRequest(app)
        .get('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`);
      expect(preDeleteRes.status).toBe(200);

      const res = await authedRequest(app)
        .delete('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`);

      expect(res.status).toBe(204);

      // Verify user is soft-deleted
      const deletedUser = await prisma.user.findUnique({
        where: { id: seededUserId },
      });

      expect(deletedUser?.deletedAt).not.toBeNull();

      // Verify profile row still exists in DB for audit/recovery
      const profileInDb = await prisma.userProfile.findUnique({
        where: { userId: seededUserId },
      });
      expect(profileInDb).not.toBeNull();

      // Verify soft-deleted user cannot access their profile via API (Redis cache invalidated immediately)
      const checkRes = await authedRequest(app)
        .get('/api/v1/profiles')
        .set('authorization', `Bearer ${validJwt}`);

      expect(checkRes.status).toBe(401);
    });

    it('GET /api/v1/profiles - rejects unauthenticated request (401)', async () => {
      const res = await authedRequest(app).get('/api/v1/profiles');
      expect(res.status).toBe(401);
    });

    it('POST /api/v1/profiles - rejects invalid payload (400)', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/profiles')
        .set('authorization', `Bearer ${secondUserJwt}`)
        .send({
          firstName: '',
          dateOfBirth: 'not-a-date',
        });

      expect(res.status).toBe(400);
    });
  });
});
