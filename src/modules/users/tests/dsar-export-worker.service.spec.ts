import { PassThrough } from 'stream';

import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  AuthCredentialType,
  ConsentChannel,
  ConsentSource,
  CreditSource,
  CreditTransactionType,
  DevicePlatform,
  DsarExportStatus,
  GenderType,
  IdentityType,
  IntentType,
  LegalConsentContext,
  LegalDocumentType,
  LikeStatus,
  MatchStatus,
  PaymentGateway,
  PaymentOrderStatus,
  Prisma,
  StorePlatform,
  SubscriptionStatus,
  TransactionChannel,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import archiver from 'archiver';
import { ClsService } from 'nestjs-cls';

import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { BigQueryAuditService } from '@infrastructure/bigquery/bigquery-audit.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { GcpStorageService } from '@infrastructure/storage/gcp-storage.service';
import { ChatsService } from '@modules/chats/chats.service';

import { DSAR_EXPORT_COMPLETED_EVENT } from '../events';
import { DsarExportWorkerService } from '../services/dsar-export-worker.service';

jest.mock('archiver-zip-encrypted', () => jest.fn());

let latestMockArchive: {
  append: jest.Mock;
  pipe: jest.Mock;
  on: jest.Mock;
  finalize: jest.Mock;
};

jest.mock('archiver', () => {
  const createMockArchive = () => {
    const pt = new PassThrough();
    latestMockArchive = {
      append: jest.fn(),
      pipe: jest.fn((dest) => pt.pipe(dest)),
      on: jest.fn((event, cb) => pt.on(event, cb)),
      finalize: jest.fn().mockImplementation(() => {
        pt.end();
        return Promise.resolve();
      }),
    };
    return latestMockArchive;
  };

  const archiverFn = jest.fn(() => createMockArchive());
  (archiverFn as unknown as Record<string, unknown>).create = jest.fn(() =>
    createMockArchive(),
  );
  (archiverFn as unknown as Record<string, unknown>).isRegisteredFormat = jest
    .fn()
    .mockReturnValue(false);
  (archiverFn as unknown as Record<string, unknown>).registerFormat = jest.fn();

  return {
    __esModule: true,
    default: archiverFn,
    ...archiverFn,
  };
});

describe('DsarExportWorkerService', () => {
  let worker: DsarExportWorkerService;
  let prisma: jest.Mocked<PrismaService>;
  let chatsService: jest.Mocked<ChatsService>;
  let identityCryptoService: jest.Mocked<IdentityCryptoService>;
  let storageService: jest.Mocked<GcpStorageService>;
  let bigQueryAuditService: jest.Mocked<BigQueryAuditService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;

  const userId = '01JB0Z9G4K3V8W2N7Q1M9P6R5U';
  const exportId = '01JB0Z9G4K3V8W2N7Q1M9P6R5T';

  beforeEach(async () => {
    const mockPrisma = {
      dsarExport: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ status: DsarExportStatus.PENDING }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          countryCode: 'IN',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          profile: {
            firstName: 'enc:v1:test-first',
            lastName: 'enc:v1:test-last',
            dateOfBirth: new Date('1995-05-15T00:00:00Z'),
            gender: GenderType.MALE,
            createdAt: new Date('2026-01-01T00:00:00Z'),
            updatedAt: new Date('2026-01-02T00:00:00Z'),
          },
        }),
      },
      identity: {
        findMany: jest.fn().mockResolvedValue([
          {
            type: IdentityType.PHONE,
            isVerified: true,
            verifiedAt: new Date('2026-01-01T00:05:00Z'),
            createdAt: new Date('2026-01-01T00:00:00Z'),
            publicValueCiphertext: 'mock-cipher',
            publicValueIv: 'mock-iv',
            publicValueTag: 'mock-tag',
            publicValueWrappedKey: 'mock-key',
            publicValueKeyId: 'key-1',
            platformIdCiphertext: null,
            platformIdIv: null,
            platformIdTag: null,
            platformIdWrappedKey: null,
            platformIdKeyId: null,
          },
        ]),
      },
      authCredential: {
        findMany: jest.fn().mockResolvedValue([
          {
            type: AuthCredentialType.PHONE,
            valueMasked: '+91••••9999',
            isPrimary: true,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      device: {
        findMany: jest.fn().mockResolvedValue([
          {
            platform: DevicePlatform.IOS,
            deviceId: 'device-123',
            appVersion: '1.2.0',
            isActive: true,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      userSubscription: {
        findMany: jest.fn().mockResolvedValue([
          {
            plan: { name: 'Premium Monthly' },
            status: SubscriptionStatus.ACTIVE,
            storePlatform: StorePlatform.APPLE,
            currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
            currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
            autoRenewing: true,
            pricePaid: new Prisma.Decimal('499.00'),
            currencyCode: 'INR',
            countryCode: 'IN',
            cancelledAt: null,
            expiresAt: new Date('2026-02-01T00:00:00Z'),
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      paymentOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            plan: { name: 'Like Pack (10)' },
            amount: 29900,
            originalAmount: 39900,
            discountAmount: 10000,
            currency: 'INR',
            gateway: PaymentGateway.RAZORPAY,
            status: PaymentOrderStatus.PAID,
            gatewayOrderId: 'order_Nx123',
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      transaction: {
        findMany: jest.fn().mockResolvedValue([
          {
            gateway: PaymentGateway.RAZORPAY,
            gatewayTransactionId: 'pay_Nx123',
            type: TransactionType.PURCHASE,
            status: TransactionStatus.COMPLETED,
            channel: TransactionChannel.WEB,
            productId: 'likes_10',
            creditsGranted: 10,
            amount: new Prisma.Decimal('299.00'),
            currency: 'INR',
            occurredAt: new Date('2026-01-01T00:00:05Z'),
            createdAt: new Date('2026-01-01T00:00:06Z'),
          },
        ]),
      },
      creditLedger: {
        findMany: jest.fn().mockResolvedValue([
          {
            amount: 10,
            transactionType: CreditTransactionType.CREDIT,
            source: CreditSource.PURCHASE,
            expiresAt: new Date('2026-04-01T00:00:00Z'),
            createdAt: new Date('2026-01-01T00:00:06Z'),
          },
        ]),
      },
      notification: {
        findMany: jest.fn().mockResolvedValue([
          {
            type: 'WELCOME',
            category: 'SYSTEM',
            title: 'Welcome to BreathAway',
            body: 'Welcome aboard!',
            link: null,
            isRead: true,
            readAt: new Date('2026-01-01T01:00:00Z'),
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      consentLedger: {
        findMany: jest.fn().mockResolvedValue([
          {
            channel: ConsentChannel.EMAIL,
            consentGranted: true,
            source: ConsentSource.SIGNUP,
            ipAddress: '127.0.0.1',
            userAgent: 'Mozilla/5.0',
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
      notificationPreference: {
        findUnique: jest.fn().mockResolvedValue({
          pushEnabled: true,
          whatsappEnabled: true,
          smsEnabled: true,
          emailEnabled: true,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        }),
      },
      like: {
        findMany: jest.fn().mockResolvedValue([
          {
            intent: IntentType.RELATIONSHIP,
            status: LikeStatus.PENDING,
            label: null,
            createdAt: new Date('2026-01-02T00:00:00Z'),
            expiresAt: null,
          },
        ]),
      },
      match: {
        findMany: jest.fn().mockResolvedValue([
          {
            status: MatchStatus.ACTIVE,
            matchedAt: new Date('2026-01-03T00:00:00Z'),
            updatedAt: new Date('2026-01-03T00:00:00Z'),
          },
        ]),
      },
      block: {
        findMany: jest.fn().mockResolvedValue([
          {
            createdAt: new Date('2026-01-04T00:00:00Z'),
          },
        ]),
      },
      userLegalConsent: {
        findMany: jest.fn().mockResolvedValue([
          {
            documentType: LegalDocumentType.PRIVACY_POLICY,
            version: '1.0.0',
            context: LegalConsentContext.SIGNUP,
            platform: DevicePlatform.IOS,
            ipAddress: '127.0.0.1',
            userAgent: 'Mozilla/5.0',
            acceptedAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      },
    };

    const mockChatsService = {
      exportChatHistory: jest.fn().mockResolvedValue([
        {
          roomId: 'room-internal-1',
          createdAt: '2026-01-03T00:00:00.000Z',
          messages: [
            {
              id: 'msg-internal-1',
              isSender: true,
              content: 'Hello there!',
              sentAt: '2026-01-03T00:01:00.000Z',
              readAt: null,
            },
          ],
        },
      ]),
    };

    const mockIdentityCryptoService = {
      decryptText: jest.fn().mockImplementation((val: string) => {
        if (val === 'enc:v1:test-first') return Promise.resolve('Alice');
        if (val === 'enc:v1:test-last') return Promise.resolve('Smith');
        return Promise.resolve(val);
      }),
      decryptPublicValue: jest.fn().mockResolvedValue('+919876543210'),
      decryptPlatformId: jest.fn().mockResolvedValue('oauth-uid-123'),
    };

    const mockStorage = {
      createWriteStream: jest.fn().mockImplementation(() => {
        const stream = new PassThrough();
        return stream;
      }),
    };

    const mockBigQuery = {
      queryUserAuditLogs: jest.fn().mockResolvedValue([
        {
          message_id: 'pubsub-msg-1',
          publish_time: '2026-01-05T00:00:00.000Z',
          data: { userId, actionType: 'user.login', countryCode: 'IN' },
          attributes: { originRequestId: 'req-1', traceContext: 'trace-1' },
        },
      ]),
    };

    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    const mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'DSAR_EXPORT_BUCKET_NAME') return 'breathaway-dsar-exports';
        if (key === 'DSAR_EXPORT_RETENTION_DAYS') return 7;
        return null;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DsarExportWorkerService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ChatsService, useValue: mockChatsService },
        { provide: IdentityCryptoService, useValue: mockIdentityCryptoService },
        { provide: GcpStorageService, useValue: mockStorage },
        { provide: BigQueryAuditService, useValue: mockBigQuery },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: ClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    worker = module.get<DsarExportWorkerService>(DsarExportWorkerService);
    prisma = module.get(PrismaService);
    chatsService = module.get(ChatsService);
    identityCryptoService = module.get(IdentityCryptoService);
    storageService = module.get(GcpStorageService);
    bigQueryAuditService = module.get(BigQueryAuditService);
    eventEmitter = module.get(EventEmitter2);
  });

  it('should be defined', () => {
    expect(worker).toBeDefined();
  });

  describe('processExport', () => {
    it('should extract data across all datastores, serialize mapped DTOs without internal IDs, stream archive, and emit event', async () => {
      // Act
      await worker.processExport(exportId, userId, 'TestPassphrase123!');

      // Assert state transitions & decryption
      expect(prisma.dsarExport.update).toHaveBeenCalledWith({
        where: { id: exportId },
        data: { status: DsarExportStatus.PROCESSING },
      });
      expect(identityCryptoService.decryptText).toHaveBeenCalledWith(
        'enc:v1:test-first',
        CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      );
      expect(identityCryptoService.decryptPublicValue).toHaveBeenCalled();

      // Assert external datastore calls
      expect(chatsService.exportChatHistory).toHaveBeenCalledWith(userId);
      expect(bigQueryAuditService.queryUserAuditLogs).toHaveBeenCalledWith(
        userId,
      );

      // Assert archive entries use mapped DTOs & zero internal IDs
      const appendedByName = new Map<string, string>();
      for (const [content, meta] of latestMockArchive.append.mock
        .calls as Array<[string, { name: string }]>) {
        appendedByName.set(meta.name, content);
      }

      expect(Array.from(appendedByName.keys())).toEqual([
        'profile.json',
        'identities.json',
        'devices.json',
        'subscriptions.json',
        'orders_and_transactions.json',
        'credits_ledger.json',
        'notifications.json',
        'consents_and_preferences.json',
        'legal_agreements_history.json',
        'interactions.json',
        'chats/conversation_1.json',
        'audit_logs.json',
        'manifest.json',
        'README.txt',
      ]);

      const consentsPayload = JSON.parse(
        appendedByName.get('consents_and_preferences.json')!,
      );
      expect(consentsPayload).toEqual({
        consentHistory: [
          {
            channel: 'Email',
            granted: true,
            method: 'Account signup',
            ipAddress: '127.0.0.1',
            userAgent: 'Mozilla/5.0',
            recordedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        currentPreferences: {
          push: true,
          whatsapp: true,
          sms: true,
          email: true,
          lastUpdatedAt: '2026-01-01T00:00:00.000Z',
        },
      });

      const chatPayload = JSON.parse(
        appendedByName.get('chats/conversation_1.json')!,
      );
      expect(chatPayload).toEqual({
        conversationNumber: 1,
        startedAt: '2026-01-03T00:00:00.000Z',
        messages: [
          {
            sender: 'You',
            content: 'Hello there!',
            sentAt: '2026-01-03T00:01:00.000Z',
            readAt: null,
          },
        ],
      });

      const manifestPayload = JSON.parse(appendedByName.get('manifest.json')!);
      expect(manifestPayload.exportReference).toBe(exportId);
      expect(manifestPayload.userId).toBeUndefined();
      expect(manifestPayload.files).toContain('chats/conversation_1.json');

      // Ensure userId and internal chat/msg IDs never appear in any JSON archive file
      for (const [name, raw] of appendedByName.entries()) {
        if (!name.endsWith('.json')) continue;
        expect(raw).not.toContain(userId);
        expect(raw).not.toContain('room-internal-1');
        expect(raw).not.toContain('msg-internal-1');
        expect(raw).not.toContain('pubsub-msg-1');
      }

      // Assert GCS stream & encryption
      expect(storageService.createWriteStream).toHaveBeenCalledWith(
        'breathaway-dsar-exports',
        `exports/${userId}/${exportId}.zip`,
        'application/zip',
        { userId, exportId },
      );
      expect(archiver.create).toHaveBeenCalledWith(
        'zip-encrypted',
        expect.objectContaining({
          encryptionMethod: 'aes256',
          password: 'TestPassphrase123!',
        }),
      );

      // Assert database update to COMPLETED & domain event emission
      expect(prisma.dsarExport.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: exportId },
          data: expect.objectContaining({
            status: DsarExportStatus.COMPLETED,
            storagePath: `exports/${userId}/${exportId}.zip`,
            checksumSha256: expect.any(String),
          }),
        }),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        DSAR_EXPORT_COMPLETED_EVENT,
        expect.objectContaining({
          userId,
          exportId,
          expiresAt: expect.any(Date),
        }),
      );
    });

    it('should update record to FAILED if a critical error occurs during extraction', async () => {
      (prisma.user.findUnique as jest.Mock).mockRejectedValue(
        new Error('Database connection lost'),
      );

      await worker.processExport(exportId, userId);

      expect(prisma.dsarExport.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: exportId },
          data: expect.objectContaining({
            status: DsarExportStatus.FAILED,
            errorMessage: 'Database connection lost',
          }),
        }),
      );
    });

    it('should return early without processing if export record is not found', async () => {
      (prisma.dsarExport.findUnique as jest.Mock).mockResolvedValue(null);

      await worker.processExport(exportId, userId);

      expect(prisma.dsarExport.update).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should return early without processing if export record is already COMPLETED (idempotency)', async () => {
      (prisma.dsarExport.findUnique as jest.Mock).mockResolvedValue({
        status: DsarExportStatus.COMPLETED,
      });

      await worker.processExport(exportId, userId);

      expect(prisma.dsarExport.update).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('handleDsarExportRequested', () => {
    it('should invoke processExport when invoked by Pub/Sub push listener', async () => {
      const processSpy = jest
        .spyOn(worker, 'processExport')
        .mockResolvedValue();

      await worker.handleDsarExportRequested(
        { exportId, userId, passphrase: 'Pass' },
        'msg-456',
      );

      expect(processSpy).toHaveBeenCalledWith(exportId, userId, 'Pass');
    });
  });
});
