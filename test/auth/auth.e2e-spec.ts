import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { IdentityType, LegalDocumentType } from '@prisma/client';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuthMethod } from '@modules/auth/utils/auth-method.utils';
import type { FirebaseValidationResult } from '@modules/firebase/firebase.service';

import {
  createAuthTestApp,
  mockEmailFirebaseToken,
  mockPhoneFirebaseToken,
} from '../helpers/app-test.helper';
import { cleanupTestUsers } from '../helpers/db-cleanup.helper';
import {
  authedRequest,
  createTestSessionAndToken,
  signTestAccessToken,
} from '../helpers/request.helper';

// ---------------------------------------------------------------------------
// Auth E2E Test Suite
//
// Strategy:
//   - Real Postgres (Docker) via .env.test
//   - FirebaseService.validateFirebaseToken is replaced by a jest.fn() mock
//   - Each describe block seeds what it needs in beforeAll / beforeEach and
//     removes it in afterAll to keep the DB clean between runs.
// ---------------------------------------------------------------------------

describe('AuthController (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let crypto: IdentityCryptoService;
  let jwtService: JwtService;
  let configService: ConfigService;
  let mockFirebaseValidation: jest.Mock<Promise<FirebaseValidationResult>>;

  // Collects all user IDs created across suites for final teardown
  const allCreatedUserIds: string[] = [];
  const createdLegalVersionIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, mockFirebaseValidation } = await createAuthTestApp());
    crypto = app.get(IdentityCryptoService);
    jwtService = app.get(JwtService);
    configService = app.get(ConfigService);

    // Ensure mandatory active legal document versions exist for signup tests
    const requiredDocTypes = [
      LegalDocumentType.TERMS_OF_SERVICE,
      LegalDocumentType.PRIVACY_POLICY,
      LegalDocumentType.CANCELLATION_POLICY,
    ];
    for (const docType of requiredDocTypes) {
      const existingActive = await prisma.legalDocumentVersion.findFirst({
        where: {
          type: docType,
          isActive: true,
          effectiveAt: { lte: new Date() },
        },
      });
      if (!existingActive) {
        const created = await prisma.legalDocumentVersion.create({
          data: {
            type: docType,
            version: `e2e-${Date.now().toString().slice(-6)}-${docType.slice(0, 4).toLowerCase()}`,
            title: `E2E ${docType}`,
            documentUrl: `https://breathaway.app/legal/${docType.toLowerCase()}`,
            contentHash: 'a'.repeat(64),
            isActive: true,
            requiresReacceptance: false,
            effectiveAt: new Date(Date.now() - 60_000),
          },
        });
        createdLegalVersionIds.push(created.id);
      }
    }

    const stalePhones = [
      '+19995550101',
      '+19995550200',
      '+19995550201',
      '+19995550300',
      '+19995550400',
      '+19995550401',
      '+19995550402',
      '+19995550500',
    ];
    for (const p of stalePhones) {
      const { publicValueHash } = await crypto.processPublicValue(
        p,
        IdentityType.PHONE,
      );
      const staleCreds = await prisma.authCredential.findMany({
        where: { valueHash: publicValueHash },
      });
      if (staleCreds.length > 0) {
        await cleanupTestUsers(
          prisma,
          staleCreds.map((c) => c.userId),
        );
      }
    }
    const staleEmails = ['newuser@e2e.test', 'devlogin@e2e.test'];
    for (const e of staleEmails) {
      const { publicValueHash } = await crypto.processPublicValue(
        e,
        IdentityType.EMAIL,
      );
      const staleCreds = await prisma.authCredential.findMany({
        where: { valueHash: publicValueHash },
      });
      if (staleCreds.length > 0) {
        await cleanupTestUsers(
          prisma,
          staleCreds.map((c) => c.userId),
        );
      }
    }
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, allCreatedUserIds);
    if (createdLegalVersionIds.length > 0) {
      await prisma.legalDocumentVersion.deleteMany({
        where: { id: { in: createdLegalVersionIds } },
      });
    }
    await app.close();
  });

  // =========================================================================
  // POST /api/v1/auth/signup
  // =========================================================================
  describe('POST /api/v1/auth/signup', () => {
    afterEach(() => {
      mockFirebaseValidation.mockReset();
    });

    it('201 – creates a new user via phone and returns pending_verification', async () => {
      const phone = `+1999555${Date.now().toString().slice(-4)}01`;
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone, false),
      );

      const res = await authedRequest(app).post('/api/v1/auth/signup').send({
        uid: 'test-uid',
        uidToken: 'mock-token',
        acceptedTermsAndPolicies: true,
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        userId: expect.any(String),
        status: 'pending_verification',
      });

      allCreatedUserIds.push(res.body.userId as string);
    });

    it('201 – creates a new user via email and returns pending_verification', async () => {
      const email = `newuser_${Date.now()}@e2e.test`;
      mockFirebaseValidation.mockResolvedValueOnce(
        mockEmailFirebaseToken(email, false),
      );

      const res = await authedRequest(app).post('/api/v1/auth/signup').send({
        uid: 'test-uid',
        uidToken: 'mock-token',
        acceptedTermsAndPolicies: true,
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        userId: expect.any(String),
        status: 'pending_verification',
      });

      allCreatedUserIds.push(res.body.userId as string);
    });

    it('409 – conflicts when credential is already verified', async () => {
      // Use a unique phone per run so residual DB rows from prior runs do not
      // trigger the unique constraint before the test can assert the 409 from
      // the auth service.
      const phone = `+1999555${Date.now().toString().slice(-4)}02`;
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: true,
          verifiedAt: new Date(),
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(user.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signup')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(409);
    });

    it('409 – conflicts when credential is unverified (pending verification)', async () => {
      // Use a unique phone per run so residual DB rows from prior runs do not
      // trigger the unique constraint before the test can assert the 409 from
      // the auth service.
      const phone = `+1999555${Date.now().toString().slice(-4)}03`;
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: false,
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(user.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signup')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(409);
    });

    it('400 – rejects missing body fields', async () => {
      const res = await authedRequest(app).post('/api/v1/auth/signup').send({});

      expect(res.status).toBe(400);
    });

    it('400 – rejects signup without mandatory legal consent', async () => {
      const phone = `+1999555${Date.now().toString().slice(-4)}04`;
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone, false),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signup')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(400);
    });
  });

  // =========================================================================
  // POST /api/v1/auth/signin
  // =========================================================================
  describe('POST /api/v1/auth/signin', () => {
    const phone = '+19995550200';
    let seededUserId: string;

    beforeAll(async () => {
      // Seed: verified user — use processPublicValue so the hash matches what
      // auth.service.ts produces after normalising the raw phone number.
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: true,
          verifiedAt: new Date(),
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      seededUserId = user.id;
      allCreatedUserIds.push(user.id);
    });

    afterEach(() => mockFirebaseValidation.mockReset());

    it('200 – signs in a verified user and returns access_token', async () => {
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accessToken: expect.any(String),
        userId: seededUserId,
      });
    });

    it('401 – rejects signin for unverified user', async () => {
      const unverifiedPhone = `+1999555${Date.now().toString().slice(-4)}21`;
      const { publicValueHash: hash } = await crypto.processPublicValue(
        unverifiedPhone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: false,
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(user.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(unverifiedPhone, false),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(401);
    });

    it('404 – not found for unknown credential', async () => {
      const unknownPhone = '+19999999999';
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(unknownPhone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(404);
    });
  });

  // =========================================================================
  // POST /api/v1/auth/signin-or-signup
  // =========================================================================
  describe('POST /api/v1/auth/signin-or-signup', () => {
    afterEach(() => mockFirebaseValidation.mockReset());

    it('200 – auto-signs-up a brand-new user and returns access_token', async () => {
      const phone = '+19995550300';
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin-or-signup')
        .send({
          uid: 'test-uid',
          uidToken: 'mock-token',
          acceptedTermsAndPolicies: true,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accessToken: expect.any(String),
        userId: expect.any(String),
      });

      allCreatedUserIds.push(res.body.userId as string);
    });

    it('200 – auto-signs-in an existing verified user', async () => {
      // Use a unique phone per run so residual DB rows from prior runs do not
      // trigger the unique constraint before the test can assert the 200.
      const phone = `+1999555${Date.now().toString().slice(-4)}01`;
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: true,
          verifiedAt: new Date(),
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(user.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin-or-signup')
        .send({
          uid: 'test-uid',
          uidToken: 'mock-token',
          acceptedTermsAndPolicies: true,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accessToken: expect.any(String),
        userId: user.id,
      });
    });

    it('401 – rejects existing but unverified user', async () => {
      // Use a unique phone per run so residual DB rows from prior runs do not
      // trigger the unique constraint before the test can assert the 401.
      const phone = `+1999555${Date.now().toString().slice(-4)}02`;
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const user = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: user.id,
          isVerified: false,
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: user.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(user.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone, false),
      );

      const res = await authedRequest(app)
        .post('/api/v1/auth/signin-or-signup')
        .send({
          uid: 'test-uid',
          uidToken: 'mock-token',
          acceptedTermsAndPolicies: true,
        });

      expect(res.status).toBe(401);
    });
  });

  // =========================================================================
  // POST /api/v1/auth/social
  // =========================================================================
  describe('POST /api/v1/auth/social', () => {
    afterEach(() => mockFirebaseValidation.mockReset());

    it('410 – rejects social auth as endpoint is permanently disabled', async () => {
      const res = await authedRequest(app).post('/api/v1/auth/social').send({
        type: 'INSTAGRAM',
        platformUserId: 'ig-user-id-001',
        handle: 'testuser_ig_001',
      });

      expect(res.status).toBe(410);
    });
  });

  // =========================================================================
  // PATCH /api/v1/auth/add-phone
  // =========================================================================
  describe('PATCH /api/v1/auth/add-phone', () => {
    let seededUserId: string;
    let validJwt: string;

    beforeAll(async () => {
      const user = await prisma.user.create({ data: {} });
      seededUserId = user.id;
      allCreatedUserIds.push(user.id);

      // Generate a real JWT with active session the same way AuthTokenService would
      validJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user.id,
      );
    });

    afterEach(() => mockFirebaseValidation.mockReset());

    it('200 – adds a new phone credential to an existing user', async () => {
      const phone = '+19995550400';
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-phone')
        .set('authorization', `Bearer ${validJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accessToken: expect.any(String),
        userId: seededUserId,
      });
    });

    it('409 – conflicts when phone is already in use', async () => {
      // Seed a different user with the same phone — use processPublicValue so
      // the hash matches what auth.service.ts produces after normalisation.
      const phone = '+19995550401';
      const { publicValueHash: hash } = await crypto.processPublicValue(
        phone,
        IdentityType.PHONE,
      );
      const otherUser = await prisma.user.create({ data: {} });
      const identity = await prisma.identity.create({
        data: {
          type: 'PHONE',
          publicValueHash: hash,
          publicValueCiphertext: Buffer.from('x'),
          publicValueIv: Buffer.from('x'),
          publicValueTag: Buffer.from('x'),
          publicValueWrappedKey: Buffer.from('x'),
          publicValueKeyId: 'key-v1',
          publicValueMasked: '**masked**',
          userId: otherUser.id,
          isVerified: true,
          verifiedAt: new Date(),
        },
      });
      await prisma.authCredential.create({
        data: {
          userId: otherUser.id,
          type: 'PHONE',
          valueHash: hash,
          valueMasked: '**masked**',
          isPrimary: true,
          identityId: identity.id,
        },
      });
      allCreatedUserIds.push(otherUser.id);

      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-phone')
        .set('authorization', `Bearer ${validJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(409);
    });

    it('409 – conflicts when Firebase token is for email, not phone', async () => {
      mockFirebaseValidation.mockResolvedValueOnce(
        mockEmailFirebaseToken('mismatch@e2e.test'),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-phone')
        .set('authorization', `Bearer ${validJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(409);
    });

    it('401 – user not found for an invalid JWT sub', async () => {
      const ghostJwt = signTestAccessToken(
        jwtService,
        configService,
        'non-existent-user-id',
      );

      const phone = '+19995550402';
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-phone')
        .set('authorization', `Bearer ${ghostJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(401);
    });

    it('401 – missing JWT header', async () => {
      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-phone')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(401);
    });
  });

  // =========================================================================
  // PATCH /api/v1/auth/add-email
  // =========================================================================
  describe('PATCH /api/v1/auth/add-email', () => {
    let seededUserId: string;
    let validJwt: string;

    beforeAll(async () => {
      const user = await prisma.user.create({ data: {} });
      seededUserId = user.id;
      allCreatedUserIds.push(user.id);

      validJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user.id,
      );
    });

    afterEach(() => mockFirebaseValidation.mockReset());

    it('200 – adds a new email credential to an existing user', async () => {
      mockFirebaseValidation.mockResolvedValueOnce(
        mockEmailFirebaseToken('addemail@e2e.test'),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-email')
        .set('authorization', `Bearer ${validJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accessToken: expect.any(String),
        userId: seededUserId,
      });
    });

    it('409 – conflicts when Firebase token is for phone, not email', async () => {
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken('+19995550500'),
      );

      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-email')
        .set('authorization', `Bearer ${validJwt}`)
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(409);
    });

    it('401 – missing JWT header', async () => {
      const res = await authedRequest(app)
        .patch('/api/v1/auth/add-email')
        .send({ uid: 'test-uid', uidToken: 'mock-token' });

      expect(res.status).toBe(401);
    });
  });

  // =========================================================================
  // POST /api/v1/auth/signout
  // =========================================================================
  describe('POST /api/v1/auth/signout', () => {
    let validJwt: string;

    beforeAll(async () => {
      const user = await prisma.user.create({ data: {} });
      allCreatedUserIds.push(user.id);

      validJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user.id,
      );
    });

    it('204 – signs out an authenticated user', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/auth/signout')
        .set('authorization', `Bearer ${validJwt}`);

      expect(res.status).toBe(204);
    });

    it('401 – rejects signout without a JWT', async () => {
      const res = await authedRequest(app).post('/api/v1/auth/signout');

      expect(res.status).toBe(401);
    });
  });

  // =========================================================================
  // POST /api/v1/auth/refresh
  // =========================================================================
  describe('POST /api/v1/auth/refresh', () => {
    afterEach(() => mockFirebaseValidation.mockReset());

    it('200 – rotates access and refresh tokens and rejects reuse of old refresh token (401)', async () => {
      const phone = `+1999555${Date.now().toString().slice(-4)}61`;
      mockFirebaseValidation.mockResolvedValueOnce(
        mockPhoneFirebaseToken(phone, true),
      );

      const signupRes = await authedRequest(app)
        .post('/api/v1/auth/signin-or-signup')
        .send({
          uid: 'test-uid',
          uidToken: 'mock-token',
          acceptedTermsAndPolicies: true,
        });

      expect(signupRes.status).toBe(200);
      allCreatedUserIds.push(signupRes.body.userId as string);
      const firstRefreshToken = signupRes.body.refreshToken as string;

      // Act — rotate tokens
      const refreshRes = await authedRequest(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstRefreshToken });

      // Assert
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.body.accessToken).toEqual(expect.any(String));
      expect(refreshRes.body.refreshToken).toEqual(expect.any(String));
      expect(refreshRes.body.refreshToken).not.toBe(firstRefreshToken);

      // Move revokedAt outside grace window so reuse triggers breach containment
      await prisma.userSession.updateMany({
        where: {
          userId: signupRes.body.userId as string,
          revokedAt: { not: null },
        },
        data: { revokedAt: new Date(Date.now() - 120_000) },
      });

      // Act — reuse detection rejects rotated-out token outside grace window
      const reuseRes = await authedRequest(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstRefreshToken });

      expect(reuseRes.status).toBe(401);
    });

    it('400 – rejects missing refreshToken field', async () => {
      const res = await authedRequest(app)
        .post('/api/v1/auth/refresh')
        .send({});

      expect(res.status).toBe(400);
    });
  });

  // =========================================================================
  // DELETE /api/v1/auth/me
  // =========================================================================
  describe('DELETE /api/v1/auth/me', () => {
    let deleteUserId: string;
    let deleteJwt: string;

    beforeAll(async () => {
      const user = await prisma.user.create({ data: {} });
      deleteUserId = user.id;
      allCreatedUserIds.push(user.id);

      deleteJwt = await createTestSessionAndToken(
        prisma,
        jwtService,
        configService,
        user.id,
      );
    });

    it('401 – rejects unauthenticated request', async () => {
      const res = await authedRequest(app)
        .delete('/api/v1/auth/me')
        .send({ confirmation: 'DELETE_MY_ACCOUNT' });

      expect(res.status).toBe(401);
    });

    it('400 – rejects invalid confirmation phrase', async () => {
      const res = await authedRequest(app)
        .delete('/api/v1/auth/me')
        .set('authorization', `Bearer ${deleteJwt}`)
        .send({ confirmation: 'WRONG_CONFIRMATION' });

      expect(res.status).toBe(400);
    });

    it('204 – soft-deletes user account and revokes active sessions', async () => {
      const res = await authedRequest(app)
        .delete('/api/v1/auth/me')
        .set('authorization', `Bearer ${deleteJwt}`)
        .send({
          confirmation: 'DELETE_MY_ACCOUNT',
          reason: 'E2E cleanup test',
        });

      expect(res.status).toBe(204);

      const dbUser = await prisma.user.findUnique({
        where: { id: deleteUserId },
      });
      expect(dbUser?.deletedAt).not.toBeNull();

      // Subsequent authenticated call with same JWT must fail with 401
      const postDeleteRes = await authedRequest(app)
        .post('/api/v1/auth/signout')
        .set('authorization', `Bearer ${deleteJwt}`);
      expect(postDeleteRes.status).toBe(401);
    });
  });
});
