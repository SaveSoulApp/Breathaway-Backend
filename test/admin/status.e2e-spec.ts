import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';

import { GcpSecretManagerService } from '@core/gcp-secret-manager/gcp-secret-manager.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { EmailVerificationProvider } from '@modules/admin/status/enums';
import { StatusModule } from '@modules/admin/status/status.module';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import {
  buildAdminAuthHeader,
  createAuthTestApp,
  enrollTestAdminTotp,
  generateFreshAdminTotpCode,
  TEST_ADMIN_EMAIL,
} from '../helpers/app-test.helper';
import { cleanupTestAdminUsers } from '../helpers/db-cleanup.helper';

describe('Admin Status Controller (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mockHttpClient: Awaited<
    ReturnType<typeof createAuthTestApp>
  >['mockHttpClient'];
  let gcpSecretManager: { getSecret: jest.Mock };
  let adminAuthHeader: string;
  let adminTotpSecret: string;

  beforeAll(async () => {
    const context = await createAuthTestApp([StatusModule]);
    app = context.app;
    prisma = context.prisma;
    mockHttpClient = context.mockHttpClient;
    gcpSecretManager = app.get(GcpSecretManagerService);
    adminAuthHeader = buildAdminAuthHeader();
    adminTotpSecret = await enrollTestAdminTotp(app);
  });

  afterAll(async () => {
    await cleanupTestAdminUsers(prisma, [TEST_ADMIN_EMAIL]);
    await app.close();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('rejects unauthenticated requests to admin status endpoints (401)', async () => {
    // Arrange
    const server = app.getHttpServer() as App;

    // Act
    const [waRes, emailRes] = await Promise.all([
      request(server).get('/api/v1/admin/status/whatsapp/templates'),
      request(server)
        .post('/api/v1/admin/status/email/verify')
        .send({ email: 'ops@breathaway.app', templateId: EmailType.WELCOME }),
    ]);

    // Assert
    expect(waRes.status).toBe(401);
    expect(emailRes.status).toBe(401);
  });

  it('GET /api/v1/admin/status/whatsapp/templates & :templateId - returns registered metadata and 404 on unknown template', async () => {
    // Arrange
    const server = app.getHttpServer() as App;

    // Act
    const listRes = await request(server)
      .get('/api/v1/admin/status/whatsapp/templates')
      .set('authorization', adminAuthHeader);
    const singleRes = await request(server)
      .get(
        `/api/v1/admin/status/whatsapp/templates/${NotificationType.WELCOME}`,
      )
      .set('authorization', adminAuthHeader);
    const unknownRes = await request(server)
      .get('/api/v1/admin/status/whatsapp/templates/UNKNOWN_TEMPLATE')
      .set('authorization', adminAuthHeader);

    // Assert
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body)).toBe(true);
    expect(listRes.body.length).toBeGreaterThan(0);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.templateId).toBe(NotificationType.WELCOME);

    expect(unknownRes.status).toBe(404);
  });

  it('GET /api/v1/admin/status/email/templates & :templateId - returns registered metadata and 404 on unknown template', async () => {
    // Arrange
    const server = app.getHttpServer() as App;

    // Act
    const listRes = await request(server)
      .get('/api/v1/admin/status/email/templates')
      .set('authorization', adminAuthHeader);
    const singleRes = await request(server)
      .get(`/api/v1/admin/status/email/templates/${EmailType.WELCOME}`)
      .set('authorization', adminAuthHeader);
    const unknownRes = await request(server)
      .get('/api/v1/admin/status/email/templates/UNKNOWN_EMAIL_TEMPLATE')
      .set('authorization', adminAuthHeader);

    // Assert
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body)).toBe(true);
    expect(listRes.body.length).toBeGreaterThan(0);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.templateId).toBe(EmailType.WELCOME);

    expect(unknownRes.status).toBe(404);
  });

  it('POST /api/v1/admin/status/whatsapp/verify - validates input (400) and returns diagnostic payload (200)', async () => {
    // Arrange
    const server = app.getHttpServer() as App;
    gcpSecretManager.getSecret.mockResolvedValueOnce('test-whatsapp-api-key');
    mockHttpClient.post.mockResolvedValueOnce({
      status: 200,
      data: {
        messages: [{ id: 'wamid.e2e-test-123', message_status: 'accepted' }],
      },
    } as never);

    // Act — invalid phone number
    const badPhoneRes = await request(server)
      .post('/api/v1/admin/status/whatsapp/verify')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send({
        phoneNumber: 'not-a-phone',
        templateId: NotificationType.WELCOME,
      });

    // Act — valid payload
    const verifyRes = await request(server)
      .post('/api/v1/admin/status/whatsapp/verify')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send({
        phoneNumber: '+919876543210',
        templateId: NotificationType.WELCOME,
      });

    // Assert
    expect(badPhoneRes.status).toBe(400);

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.templateId).toBe(NotificationType.WELCOME);
    expect(verifyRes.body.recipient).toBeDefined();
    expect(verifyRes.body.checkedAt).toBeDefined();
  });

  it('POST /api/v1/admin/status/email/verify - validates input (400) and returns diagnostic attempts (200)', async () => {
    // Arrange
    const server = app.getHttpServer() as App;
    gcpSecretManager.getSecret.mockResolvedValueOnce('re_test_api_key_e2e');
    mockHttpClient.post.mockResolvedValueOnce({
      status: 200,
      data: { id: 'resend-msg-e2e-123' },
    } as never);

    // Act — invalid email
    const badEmailRes = await request(server)
      .post('/api/v1/admin/status/email/verify')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send({
        email: 'invalid-email',
        templateId: EmailType.WELCOME,
      });

    // Act — valid payload targeting Resend
    const verifyRes = await request(server)
      .post('/api/v1/admin/status/email/verify')
      .set('authorization', adminAuthHeader)
      .set(
        'x-admin-totp',
        await generateFreshAdminTotpCode(prisma, adminTotpSecret),
      )
      .send({
        email: 'ops-e2e@breathaway.app',
        templateId: EmailType.WELCOME,
        provider: EmailVerificationProvider.RESEND,
        placeholders: { name: 'Tester' },
      });

    // Assert
    expect(badEmailRes.status).toBe(400);

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.templateId).toBe(EmailType.WELCOME);
    expect(Array.isArray(verifyRes.body.attempts)).toBe(true);
    expect(verifyRes.body.attempts.length).toBeGreaterThanOrEqual(1);
    expect(verifyRes.body.checkedAt).toBeDefined();
  });
});
