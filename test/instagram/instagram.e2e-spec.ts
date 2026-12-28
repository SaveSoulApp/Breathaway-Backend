import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { GcpSecretManagerService } from '@core/gcp-secret-manager/gcp-secret-manager.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { InstagramModule } from '@modules/instagram/instagram.module';

import {
  AppTestContext,
  buildAdminAuthHeader,
  createAuthTestApp,
  enrollTestAdminTotp,
  generateFreshAdminTotpCode,
  TEST_ADMIN_EMAIL,
} from '../helpers/app-test.helper';
import { cleanupTestAdminUsers } from '../helpers/db-cleanup.helper';
import { authedRequest } from '../helpers/request.helper';

describe('InstagramController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let configService: ConfigService;
  let gcpSecretManager: GcpSecretManagerService;
  let mockHttpClient: AppTestContext['mockHttpClient'];
  let adminAuthHeader: string;
  let adminTotpSecret: string;

  beforeAll(async () => {
    const context = await createAuthTestApp([InstagramModule]);
    app = context.app;
    prisma = context.prisma;
    configService = app.get(ConfigService);
    gcpSecretManager = app.get(GcpSecretManagerService);
    mockHttpClient = context.mockHttpClient;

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

  describe('GET /api/v1/instagram/refresh-token', () => {
    it('200 – refreshes access token without saving to secret manager', async () => {
      const mockResponse = {
        data: { access_token: 'new-access-token', token_type: 'bearer' },
      };
      mockHttpClient.get.mockResolvedValueOnce(mockResponse);

      const res = await authedRequest(app)
        .get('/api/v1/instagram/refresh-token?token=valid-old-token')
        .set('authorization', adminAuthHeader);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(mockResponse.data);

      expect(mockHttpClient.get).toHaveBeenCalledWith(
        'https://graph.facebook.com/refresh_access_token',
        {
          params: {
            grant_type: 'ig_refresh_token',
            access_token: 'valid-old-token',
          },
        },
      );
      expect(gcpSecretManager.upsertSecret).not.toHaveBeenCalled();
    });

    it('401 – unauthorized if admin auth missing', async () => {
      const res = await authedRequest(app).get(
        '/api/v1/instagram/refresh-token?token=valid-old-token',
      );
      expect(res.status).toBe(401);
    });

    it('500 – handles instagram api failure', async () => {
      mockHttpClient.get.mockRejectedValueOnce({
        response: { data: 'API Error', status: 500 },
      });

      const res = await authedRequest(app)
        .get('/api/v1/instagram/refresh-token?token=valid-old-token')
        .set('authorization', adminAuthHeader);

      expect(res.status).toBe(502);
    });
  });

  describe('GET /api/v1/instagram/refresh-env-token', () => {
    it('200 – refreshes system access token using config', async () => {
      const mockResponse = { data: { access_token: 'new-env-token' } };
      mockHttpClient.get.mockResolvedValueOnce(mockResponse);

      const envToken = configService.get<string>('INSTAGRAM_ACCESS_TOKEN');

      const res = await authedRequest(app)
        .get('/api/v1/instagram/refresh-env-token')
        .set('authorization', adminAuthHeader)
        .set(
          'x-admin-totp',
          await generateFreshAdminTotpCode(prisma, adminTotpSecret),
        );

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(mockResponse.data);

      expect(mockHttpClient.get).toHaveBeenCalledWith(
        'https://graph.facebook.com/refresh_access_token',
        {
          params: {
            grant_type: 'ig_refresh_token',
            access_token: envToken,
          },
        },
      );
      expect(gcpSecretManager.upsertSecret).toHaveBeenCalledWith(
        'access-token-instagram',
        'new-env-token',
      );
    });
  });
});
