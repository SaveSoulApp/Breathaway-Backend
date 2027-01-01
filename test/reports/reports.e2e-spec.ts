import * as crypto from 'crypto';

import { INestApplication } from '@nestjs/common';
import { DevicePlatform, GenderType, IdentityType } from '@prisma/client';
import request from 'supertest';

import { PrismaService } from '@infrastructure/database/prisma.service';
import { AdminModule } from '@modules/admin/admin.module';
import { ReportsModule } from '@modules/reports/reports.module';

import {
  buildAdminAuthHeader,
  createAuthTestApp,
} from '../helpers/app-test.helper';
import { cleanupTestUsers } from '../helpers/db-cleanup.helper';

describe('ReportsModule (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authHeader: string;

  const allCreatedUserIds: string[] = [];

  beforeAll(async () => {
    // We also include AdminModule just in case AdminOidcAuthGuard needs any global setup from it,
    // but the endpoints are on ReportsModule.
    const context = await createAuthTestApp([ReportsModule, AdminModule]);
    app = context.app;
    prisma = context.prisma;

    authHeader = buildAdminAuthHeader();

    // Seed a user to ensure non-zero stats across all report test cases
    const user = await prisma.user.create({ data: {} });
    allCreatedUserIds.push(user.id);

    await prisma.userProfile.create({
      data: {
        userId: user.id,
        firstName: 'Admin Test',
        gender: GenderType.MALE,
      },
    });

    await prisma.identity.create({
      data: {
        userId: user.id,
        type: IdentityType.EMAIL,
        publicValueHash: crypto.randomBytes(32),
        publicValueCiphertext: Buffer.from('x'),
        publicValueIv: Buffer.from('x'),
        publicValueTag: Buffer.from('x'),
        publicValueWrappedKey: Buffer.from('x'),
        publicValueKeyId: 'k',
      },
    });

    await prisma.device.create({
      data: {
        userId: user.id,
        token: crypto.randomBytes(16).toString('hex'),
        platform: DevicePlatform.IOS,
      },
    });
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, allCreatedUserIds);
    await app.close();
  });

  describe('GET /api/v1/reports/total', () => {
    it('should reject unauthorized requests', async () => {
      const res = await request(app.getHttpServer()).get(
        '/api/v1/reports/total',
      );
      expect(res.status).toBe(401);
    });

    it('should reject requests with invalid credentials', async () => {
      const invalidAuth = buildAdminAuthHeader('wrong-token');
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/total')
        .set('Authorization', invalidAuth);
      expect(res.status).toBe(401);
    });

    it('should return the total report for authorized admin', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/total')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('users');
      expect(res.body.users.total).toBeGreaterThanOrEqual(1);
      expect(res.body.users.completedProfiles).toBeGreaterThanOrEqual(1);
      expect(res.body.identities.split.email).toBeGreaterThanOrEqual(1);
      expect(res.body.devices.platformSplit.ios).toBeGreaterThanOrEqual(1);
    });
  });

  describe('GET /api/v1/reports/timeframe', () => {
    it('should return timeframe report for given dates', async () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - 1);
      const endDate = new Date();
      endDate.setDate(endDate.getDate() + 1);

      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/timeframe')
        .query({
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
        })
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('timeframe');
      expect(res.body.users.acquired).toBeGreaterThanOrEqual(1); // User created in beforeAll
    });
  });

  describe('Executive & Analytical Report Endpoints', () => {
    it('GET /api/v1/reports/summary - rejects unauthenticated (401) and returns KPI summary (200)', async () => {
      // Act & Assert — unauthenticated
      const unauthRes = await request(app.getHttpServer()).get(
        '/api/v1/reports/summary',
      );
      expect(unauthRes.status).toBe(401);

      // Act & Assert — authenticated
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/summary')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('users');
      expect(res.body).toHaveProperty('financial');
      expect(res.body).toHaveProperty('engagement');
      expect(res.body).toHaveProperty('viral');
      expect(res.body).toHaveProperty('chat');
      expect(res.body.users.total).toBeGreaterThanOrEqual(1);
    });

    it('GET /api/v1/reports/users - returns demographics, geography, and device distribution (200)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/users')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(typeof res.body.total).toBe('number');
      expect(typeof res.body.active30d).toBe('number');
      expect(typeof res.body.completedProfiles).toBe('number');
      expect(res.body).toHaveProperty('demographics');
      expect(res.body).toHaveProperty('devices');
    });

    it('GET /api/v1/reports/engagement - returns viral loop, likes, and chat metrics (200)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/engagement')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('identities');
      expect(res.body).toHaveProperty('likes');
      expect(res.body).toHaveProperty('matches');
      expect(res.body).toHaveProperty('chats');
      expect(res.body).toHaveProperty('safety');
    });

    it('GET /api/v1/reports/financial - returns revenue and subscription metrics (200)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/financial')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('revenue');
      expect(res.body).toHaveProperty('orders');
      expect(res.body).toHaveProperty('subscriptions');
    });

    it('GET /api/v1/reports/trends - returns time-series points (200) and rejects invalid metric (400)', async () => {
      const badRes = await request(app.getHttpServer())
        .get('/api/v1/reports/trends?metric=invalid_metric')
        .set('Authorization', authHeader);
      expect(badRes.status).toBe(400);

      const res = await request(app.getHttpServer())
        .get('/api/v1/reports/trends?interval=day&metric=users')
        .set('Authorization', authHeader);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('interval', 'day');
      expect(res.body).toHaveProperty('metric', 'users');
      expect(Array.isArray(res.body.data)).toBe(true);
    });
  });
});
