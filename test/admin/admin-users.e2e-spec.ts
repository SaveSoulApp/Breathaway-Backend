import { INestApplication } from '@nestjs/common';
import { AuthCredentialType, IdentityType } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';

import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AdminModule } from '@modules/admin/admin.module';

import {
  buildAdminAuthHeader,
  createAuthTestApp,
  createTestAdminStepUpToken,
  enrollTestAdminTotp,
  TEST_ADMIN_EMAIL,
} from '../helpers/app-test.helper';
import {
  cleanupTestAdminUsers,
  cleanupTestUsers,
} from '../helpers/db-cleanup.helper';

describe('AdminUsersController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let crypto: IdentityCryptoService;
  let adminAuthHeader: string;
  let adminStepUpToken: string;

  const allCreatedUserIds: string[] = [];
  let activeUserId: string;
  let deletedUserId: string;
  const activePhone = `+9198765${Date.now().toString().slice(-5)}`;
  const activePhoneLast4 = activePhone.slice(-4);

  beforeAll(async () => {
    const context = await createAuthTestApp([AdminModule]);
    app = context.app;
    prisma = context.prisma;
    crypto = app.get(IdentityCryptoService);

    adminAuthHeader = buildAdminAuthHeader();
    const totpSecret = await enrollTestAdminTotp(app);
    adminStepUpToken = await createTestAdminStepUpToken(app, totpSecret);

    // Seed active user with encrypted profile & phone credential
    const encryptedFirstName = await crypto.encryptText(
      'Aarav',
      CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    );
    const encryptedLastName = await crypto.encryptText(
      'Mehta',
      CRYPTO_AAD.USER_PROFILE_LAST_NAME,
    );
    const phoneData = await crypto.processPublicValue(
      activePhone,
      IdentityType.PHONE,
    );

    const activeUser = await prisma.user.create({
      data: {
        countryCode: 'IN',
        profile: {
          create: {
            firstName: encryptedFirstName,
            lastName: encryptedLastName,
          },
        },
      },
    });
    activeUserId = activeUser.id;
    allCreatedUserIds.push(activeUser.id);

    const identity = await prisma.identity.create({
      data: {
        userId: activeUser.id,
        type: IdentityType.PHONE,
        isVerified: true,
        verifiedAt: new Date(),
        ...phoneData,
      },
    });

    await prisma.authCredential.create({
      data: {
        userId: activeUser.id,
        type: AuthCredentialType.PHONE,
        valueHash: phoneData.publicValueHash,
        valueMasked: phoneData.publicValueMasked,
        isPrimary: true,
        identityId: identity.id,
      },
    });

    // Seed soft-deleted user
    const deletedUser = await prisma.user.create({
      data: {
        countryCode: 'US',
        deletedAt: new Date(),
      },
    });
    deletedUserId = deletedUser.id;
    allCreatedUserIds.push(deletedUser.id);
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, allCreatedUserIds);
    await cleanupTestAdminUsers(prisma, [TEST_ADMIN_EMAIL]);
    await app.close();
  });

  describe('POST /api/v1/admin/users/search', () => {
    it('rejects unauthenticated requests without OIDC token (401)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .send({});

      // Assert
      expect(res.status).toBe(401);
    });

    it('rejects OIDC requests without step-up session or TOTP (403)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .set('authorization', adminAuthHeader)
        .send({});

      // Assert
      expect(res.status).toBe(403);
    });

    it('rejects invalid query payload (400)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', adminStepUpToken)
        .send({
          page: 0,
          phoneLast4: 'abcd',
          countryCode: 'IND',
        });

      // Assert
      expect(res.status).toBe(400);
    });

    it('searches by exact E.164 phoneNumber and returns decrypted profile and phone (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', adminStepUpToken)
        .send({
          phoneNumber: activePhone,
          status: 'ACTIVE',
        });

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.meta).toMatchObject({
        page: 1,
        total: 1,
      });
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({
        id: activeUserId,
        phoneNumber: activePhone,
        firstName: 'Aarav',
        lastName: 'Mehta',
        countryCode: 'IN',
        isDeleted: false,
      });
    });

    it('filters by phoneLast4 and userId prefix (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', adminStepUpToken)
        .send({
          phoneLast4: activePhoneLast4,
          userId: activeUserId.slice(0, 10),
        });

      // Assert
      expect(res.status).toBe(200);
      const found = res.body.data.find(
        (u: { id: string }) => u.id === activeUserId,
      );
      expect(found).toBeDefined();
    });

    it('filters soft-deleted users when status=DELETED (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/users/search')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', adminStepUpToken)
        .send({
          userId: deletedUserId,
          status: 'DELETED',
        });

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({
        id: deletedUserId,
        isDeleted: true,
        countryCode: 'US',
      });
      expect(res.body.data[0].deletedAt).not.toBeNull();
    });
  });
});
