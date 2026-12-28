import { randomUUID } from 'crypto';

import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { LegalDocumentType } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';

import { PrismaService } from '@infrastructure/database/prisma.service';
import { LegalModule } from '@modules/legal/legal.module';

import {
  buildAdminAuthHeader,
  createAuthTestApp,
  enrollTestAdminTotp,
  generateFreshAdminTotpCode,
  TEST_ADMIN_EMAIL,
} from '../helpers/app-test.helper';
import {
  cleanupTestAdminUsers,
  cleanupTestUsers,
} from '../helpers/db-cleanup.helper';
import {
  authedRequest,
  createTestSessionAndToken,
} from '../helpers/request.helper';

describe('Legal Compliance & Consent (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwtService: JwtService;
  let configService: ConfigService;

  const createdUserIds: string[] = [];
  const createdVersionIds: string[] = [];

  let userId: string;
  let accessToken: string;
  let adminAuthHeader: string;
  let adminTotpSecret: string;
  let publishedVersion: string;

  beforeAll(async () => {
    const context = await createAuthTestApp([LegalModule]);
    app = context.app;
    prisma = context.prisma;
    jwtService = app.get(JwtService);
    configService = app.get(ConfigService);

    const user = await prisma.user.create({ data: {} });
    userId = user.id;
    createdUserIds.push(user.id);

    accessToken = await createTestSessionAndToken(
      prisma,
      jwtService,
      configService,
      userId,
    );
    adminAuthHeader = buildAdminAuthHeader();
    adminTotpSecret = await enrollTestAdminTotp(app);
    publishedVersion = `99.0.${Date.now()}-${randomUUID().slice(0, 6)}`;
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.userLegalConsent.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
    }
    if (createdVersionIds.length > 0) {
      await prisma.legalDocumentVersion.deleteMany({
        where: { id: { in: createdVersionIds } },
      });
    }
    await cleanupTestUsers(prisma, createdUserIds);
    await cleanupTestAdminUsers(prisma, [TEST_ADMIN_EMAIL]);
    await app.close();
  });

  it('POST /api/v1/legal/admin/versions - returns 401 without admin OIDC token', async () => {
    // Act
    const res = await request(app.getHttpServer() as App)
      .post('/api/v1/legal/admin/versions')
      .send({
        type: LegalDocumentType.TERMS_OF_SERVICE,
        version: publishedVersion,
        title: 'Terms and Conditions E2E',
        documentUrl: 'https://breathaway.app/terms',
        contentHash: 'a'.repeat(64),
      });

    // Assert
    expect(res.status).toBe(401);
  });

  it('POST /api/v1/legal/admin/versions - publishes a new version (201) and rejects duplicates (409)', async () => {
    // Arrange
    const payload = {
      type: LegalDocumentType.TERMS_OF_SERVICE,
      version: publishedVersion,
      title: 'Terms and Conditions E2E',
      documentUrl: 'https://breathaway.app/terms',
      contentHash: 'b'.repeat(64),
      requiresReacceptance: true,
      effectiveAt: new Date(Date.now() - 60_000).toISOString(),
    };

    // Act — publish first time
    const createRes = await request(app.getHttpServer() as App)
      .post('/api/v1/legal/admin/versions')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send(payload);

    // Assert
    expect(createRes.status).toBe(201);
    expect(createRes.body.id).toBeDefined();
    expect(createRes.body.version).toBe(publishedVersion);
    createdVersionIds.push(createRes.body.id);

    // Act — duplicate publish
    const duplicateRes = await request(app.getHttpServer() as App)
      .post('/api/v1/legal/admin/versions')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send(payload);

    // Assert
    expect(duplicateRes.status).toBe(409);
  });

  it('GET /api/v1/legal/documents - returns active legal documents publicly (200)', async () => {
    // Act
    const res = await request(app.getHttpServer() as App).get(
      '/api/v1/legal/documents',
    );

    // Assert
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const matching = (res.body as Array<{ version: string }>).find(
      (doc) => doc.version === publishedVersion,
    );
    expect(matching).toBeDefined();
  });

  it('GET /api/v1/legal/status - returns 401 without JWT and pending document with JWT', async () => {
    // Act — unauthenticated
    const unauthRes = await authedRequest(app).get('/api/v1/legal/status');
    expect(unauthRes.status).toBe(401);

    // Act — authenticated user prior to acceptance
    const authRes = await authedRequest(app)
      .get('/api/v1/legal/status')
      .set('authorization', `Bearer ${accessToken}`);

    // Assert
    expect(authRes.status).toBe(200);
    expect(authRes.body.isCompliant).toBe(false);
    const pendingVersions = (
      authRes.body.pendingDocuments as Array<{ version: string }>
    ).map((doc) => doc.version);
    expect(pendingVersions).toContain(publishedVersion);
  });

  it('POST /api/v1/legal/consents - validates payload (400), rejects missing version (404), and records consent (200)', async () => {
    // Act — invalid empty array
    const invalidRes = await authedRequest(app)
      .post('/api/v1/legal/consents')
      .set('authorization', `Bearer ${accessToken}`)
      .send({ consents: [] });
    expect(invalidRes.status).toBe(400);

    // Act — non-existent version
    const missingRes = await authedRequest(app)
      .post('/api/v1/legal/consents')
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        consents: [
          {
            documentType: LegalDocumentType.TERMS_OF_SERVICE,
            version: 'non-existent-version-e2e',
          },
        ],
      });
    expect(missingRes.status).toBe(404);

    // Act — valid consent acceptance
    const acceptRes = await authedRequest(app)
      .post('/api/v1/legal/consents')
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        consents: [
          {
            documentType: LegalDocumentType.TERMS_OF_SERVICE,
            version: publishedVersion,
          },
        ],
      });

    // Assert
    expect(acceptRes.status).toBe(200);
    expect(Array.isArray(acceptRes.body)).toBe(true);
    expect(acceptRes.body).toHaveLength(1);
    expect(acceptRes.body[0].version).toBe(publishedVersion);
    expect(acceptRes.body[0].documentType).toBe(
      LegalDocumentType.TERMS_OF_SERVICE,
    );
  });

  it('GET /api/v1/legal/status & /history - reflects accepted consent in compliance status and audit trail', async () => {
    // Act — compliance status after accepting
    const statusRes = await authedRequest(app)
      .get('/api/v1/legal/status')
      .set('authorization', `Bearer ${accessToken}`);

    // Assert
    expect(statusRes.status).toBe(200);
    const pendingVersions = (
      statusRes.body.pendingDocuments as Array<{ version: string }>
    ).map((doc) => doc.version);
    expect(pendingVersions).not.toContain(publishedVersion);

    // Act — consent history
    const historyRes = await authedRequest(app)
      .get('/api/v1/legal/history?page=1&limit=10')
      .set('authorization', `Bearer ${accessToken}`);

    // Assert
    expect(historyRes.status).toBe(200);
    expect(Array.isArray(historyRes.body.data)).toBe(true);
    expect(historyRes.body.data.length).toBeGreaterThanOrEqual(1);
    expect(historyRes.body.data[0].version).toBe(publishedVersion);
    expect(historyRes.body.meta).toBeDefined();
  });
});
