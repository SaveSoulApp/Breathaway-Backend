import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';

import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  generateTotpCode,
  TOTP_PERIOD_SECONDS,
} from '@modules/admin/security/utils/totp.utils';

import {
  buildAdminAuthHeader,
  createAuthTestApp,
  generateFreshAdminTotpCode,
  TEST_ADMIN_EMAIL,
  TEST_ADMIN_SUB,
} from '../helpers/app-test.helper';
import { cleanupTestAdminUsers } from '../helpers/db-cleanup.helper';

describe('AdminSecurityController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminAuthHeader: string;

  const secondaryAdminEmail = `e2e-sec-admin-${Date.now()}@breathaway.com`;
  let enrolledSecret: string;
  let backupCodes: string[] = [];
  let stepUpToken: string;
  let secondaryAdminId: string;

  beforeAll(async () => {
    const context = await createAuthTestApp();
    app = context.app;
    prisma = context.prisma;
    adminAuthHeader = buildAdminAuthHeader();

    // Ensure clean starting state for test admin records
    await cleanupTestAdminUsers(prisma, [
      TEST_ADMIN_EMAIL,
      secondaryAdminEmail,
    ]);
  });

  afterAll(async () => {
    await cleanupTestAdminUsers(prisma, [
      TEST_ADMIN_EMAIL,
      secondaryAdminEmail,
    ]);
    await app.close();
  });

  describe('Authentication & Initial Status', () => {
    it('GET /api/v1/admin/security/me - rejects unauthenticated request (401)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server).get('/api/v1/admin/security/me');

      // Assert
      expect(res.status).toBe(401);
    });

    it('GET /api/v1/admin/security/me - auto-provisions unenrolled admin (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .get('/api/v1/admin/security/me')
        .set('authorization', adminAuthHeader);

      // Assert
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        email: TEST_ADMIN_EMAIL,
        adminSub: TEST_ADMIN_SUB,
        isActive: true,
        totpEnabled: false,
        backupCodesRemaining: 0,
        hasActiveStepUpSession: false,
        stepUpExpiresAt: null,
      });
    });

    it('GET /api/v1/admin/security/admins - blocks unenrolled admin (403)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .get('/api/v1/admin/security/admins')
        .set('authorization', adminAuthHeader);

      // Assert
      expect(res.status).toBe(403);
    });
  });

  describe('TOTP Enrollment Lifecycle', () => {
    it('POST /api/v1/admin/security/totp/enroll/start - generates enrollment secret and URI (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/security/totp/enroll/start')
        .set('authorization', adminAuthHeader);

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.otpauthUri).toContain('otpauth://totp/');
      expect(res.body.manualSecret).toBeDefined();
      expect(res.body.accountName).toBe(TEST_ADMIN_EMAIL);
      expect(res.body.expiresAt).toBeDefined();

      enrolledSecret = res.body.manualSecret as string;
    });

    it('POST /api/v1/admin/security/totp/enroll/confirm - rejects invalid code format (400) and wrong code (403)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act & Assert — invalid format
      const badFormatRes = await request(server)
        .post('/api/v1/admin/security/totp/enroll/confirm')
        .set('authorization', adminAuthHeader)
        .send({ code: '12' });
      expect(badFormatRes.status).toBe(400);

      // Act & Assert — wrong 6-digit code
      const wrongCode =
        generateTotpCode(
          enrolledSecret,
          Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS),
        ) === '000000'
          ? '111111'
          : '000000';
      const wrongRes = await request(server)
        .post('/api/v1/admin/security/totp/enroll/confirm')
        .set('authorization', adminAuthHeader)
        .send({ code: wrongCode });
      expect(wrongRes.status).toBe(403);
    });

    it('POST /api/v1/admin/security/totp/enroll/confirm - completes enrollment and returns backup codes (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;
      const currentStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
      const validCode = generateTotpCode(enrolledSecret, currentStep);

      // Act
      const res = await request(server)
        .post('/api/v1/admin/security/totp/enroll/confirm')
        .set('authorization', adminAuthHeader)
        .send({ code: validCode });

      // Assert
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.backupCodes)).toBe(true);
      expect(res.body.backupCodes).toHaveLength(8);
      expect(res.body.generatedAt).toBeDefined();

      backupCodes = res.body.backupCodes as string[];
    });

    it('POST /api/v1/admin/security/totp/enroll/start - rejects re-enrollment once enabled (409)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const res = await request(server)
        .post('/api/v1/admin/security/totp/enroll/start')
        .set('authorization', adminAuthHeader);

      // Assert
      expect(res.status).toBe(409);
    });
  });

  describe('Step-Up Sessions & Replay / Backup Code Enforcement', () => {
    it('POST /api/v1/admin/security/step-up - rejects replay of the enrollment TOTP code in the same 30s step (403)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;
      const currentStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
      const replayedCode = generateTotpCode(enrolledSecret, currentStep);

      // Act
      const res = await request(server)
        .post('/api/v1/admin/security/step-up')
        .set('authorization', adminAuthHeader)
        .send({ code: replayedCode });

      // Assert
      expect(res.status).toBe(403);
    });

    it('POST /api/v1/admin/security/step-up - accepts next-step code within window and issues step-up token (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;
      const nextStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS) + 1;
      const validCode = generateTotpCode(enrolledSecret, nextStep);

      // Act
      const res = await request(server)
        .post('/api/v1/admin/security/step-up')
        .set('authorization', adminAuthHeader)
        .send({ code: validCode });

      // Assert
      expect(res.status).toBe(200);
      expect(typeof res.body.stepUpToken).toBe('string');
      expect(res.body.ttlSeconds).toBe(900);
      expect(res.body.expiresAt).toBeDefined();

      stepUpToken = res.body.stepUpToken as string;
    });

    it('GET /api/v1/admin/security/me & /admins - recognizes active step-up session (200)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const meRes = await request(server)
        .get('/api/v1/admin/security/me')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', stepUpToken);

      const adminsRes = await request(server)
        .get('/api/v1/admin/security/admins')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', stepUpToken);

      // Assert
      expect(meRes.status).toBe(200);
      expect(meRes.body.hasActiveStepUpSession).toBe(true);
      expect(meRes.body.totpEnabled).toBe(true);

      expect(adminsRes.status).toBe(200);
      expect(Array.isArray(adminsRes.body)).toBe(true);
      expect(
        adminsRes.body.some(
          (a: { email: string }) => a.email === TEST_ADMIN_EMAIL,
        ),
      ).toBe(true);
    });

    it('DELETE /api/v1/admin/security/step-up - revokes step-up session and subsequent Tier 2 read fails (403)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const revokeRes = await request(server)
        .delete('/api/v1/admin/security/step-up')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', stepUpToken);

      const postRevokeRes = await request(server)
        .get('/api/v1/admin/security/admins')
        .set('authorization', adminAuthHeader)
        .set('x-admin-stepup-token', stepUpToken);

      // Assert
      expect(revokeRes.status).toBe(204);
      expect(postRevokeRes.status).toBe(403);
    });

    it('POST /api/v1/admin/security/totp/backup-codes/regenerate - requires fresh TOTP (403 with step-up only, 200 with backup code, single-use)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act & Assert — missing x-admin-totp rejected
      const missingRes = await request(server)
        .post('/api/v1/admin/security/totp/backup-codes/regenerate')
        .set('authorization', adminAuthHeader);
      expect(missingRes.status).toBe(403);

      // Act & Assert — single-use backup code succeeds
      const usedBackupCode = backupCodes[0];
      const regenRes = await request(server)
        .post('/api/v1/admin/security/totp/backup-codes/regenerate')
        .set('authorization', adminAuthHeader)
        .set('x-admin-totp', usedBackupCode);
      expect(regenRes.status).toBe(200);
      expect(regenRes.body.backupCodes).toHaveLength(8);

      // Act & Assert — reusing consumed backup code fails (403)
      const reuseRes = await request(server)
        .post('/api/v1/admin/security/totp/backup-codes/regenerate')
        .set('authorization', adminAuthHeader)
        .set('x-admin-totp', usedBackupCode);
      expect(reuseRes.status).toBe(403);
    });
  });

  describe('Admin User Management (Add, Status, Reset TOTP)', () => {
    it('POST /api/v1/admin/security/admins - provisions a new admin (201) and rejects duplicate email (409)', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act — create
      const createRes = await request(server)
        .post('/api/v1/admin/security/admins')
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        )
        .send({
          email: secondaryAdminEmail,
          displayName: 'Secondary E2E Admin',
        });

      // Assert
      expect(createRes.status).toBe(201);
      expect(createRes.body.email).toBe(secondaryAdminEmail);
      expect(createRes.body.isActive).toBe(true);
      expect(createRes.body.totpEnabled).toBe(false);
      secondaryAdminId = createRes.body.id as string;

      // Act — duplicate email
      const dupRes = await request(server)
        .post('/api/v1/admin/security/admins')
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        )
        .send({
          email: secondaryAdminEmail,
        });

      // Assert
      expect(dupRes.status).toBe(409);
    });

    it('PATCH /api/v1/admin/security/admins/:id/status - prevents self-disable (400), toggles target admin (200), and returns 404 for unknown ID', async () => {
      // Arrange
      const server = app.getHttpServer() as App;
      const selfAdmin = await prisma.adminUser.findUniqueOrThrow({
        where: { email: TEST_ADMIN_EMAIL },
      });

      // Act & Assert — self-deactivation forbidden
      const selfDisableRes = await request(server)
        .patch(`/api/v1/admin/security/admins/${selfAdmin.id}/status`)
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        )
        .send({ isActive: false });
      expect(selfDisableRes.status).toBe(400);

      // Act & Assert — disable secondary admin
      const disableRes = await request(server)
        .patch(`/api/v1/admin/security/admins/${secondaryAdminId}/status`)
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        )
        .send({ isActive: false });
      expect(disableRes.status).toBe(200);
      expect(disableRes.body.isActive).toBe(false);

      // Act & Assert — unknown ID
      const notFoundRes = await request(server)
        .patch('/api/v1/admin/security/admins/01NONEXISTENTADMINID00000/status')
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        )
        .send({ isActive: true });
      expect(notFoundRes.status).toBe(404);
    });

    it('POST /api/v1/admin/security/admins/:id/totp/reset - resets TOTP for target admin (200) and returns 404 for unknown ID', async () => {
      // Arrange
      const server = app.getHttpServer() as App;

      // Act
      const resetRes = await request(server)
        .post(`/api/v1/admin/security/admins/${secondaryAdminId}/totp/reset`)
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        );

      const notFoundRes = await request(server)
        .post(
          '/api/v1/admin/security/admins/01NONEXISTENTADMINID00000/totp/reset',
        )
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, enrolledSecret),
        );

      // Assert
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.totpEnabled).toBe(false);
      expect(resetRes.body.backupCodesRemaining).toBe(0);

      expect(notFoundRes.status).toBe(404);
    });
  });
});
