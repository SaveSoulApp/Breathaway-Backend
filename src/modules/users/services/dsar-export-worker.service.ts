import { createHash } from 'crypto';
import { PassThrough } from 'stream';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DsarExportStatus } from '@prisma/client';
import type { Archiver, ArchiverOptions } from 'archiver';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { BigQueryAuditService } from '@infrastructure/bigquery/bigquery-audit.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { GcpStorageService } from '@infrastructure/storage/gcp-storage.service';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';
import { ChatsService } from '@modules/chats/chats.service';

import {
  DSAR_EXPORT_COMPLETED_EVENT,
  DsarExportCompletedEvent,
} from '../events';
import {
  DsarExportMapper,
  RawDsarIdentityInput,
  RawDsarUserProfileInput,
} from '../mappers/dsar-export.mapper';

/**
 * Background worker service reacting to Pub/Sub events to extract, decrypt,
 * package, and upload DSAR data archives directly to Google Cloud Storage.
 */
@Injectable()
export class DsarExportWorkerService extends BaseService {
  private readonly bucketName: string;
  private readonly retentionDays: number;
  private static readonly ENCRYPTION_METHOD = 'aes256';

  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly chatsService: ChatsService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly storageService: GcpStorageService,
    private readonly bigQueryAuditService: BigQueryAuditService,
  ) {
    super(logger);
    const configuredBucket = this.configService.get<string>(
      'DSAR_EXPORT_BUCKET_NAME',
    );
    const projectId = this.configService.get<string>('GCP_PROJECT_ID');
    this.bucketName =
      configuredBucket ??
      (projectId ? `${projectId}-dsar-exports` : 'breathaway-dsar-exports');
    this.retentionDays = Number(
      this.configService.get<number>('DSAR_EXPORT_RETENTION_DAYS') ?? 7,
    );
  }

  /**
   * Lazily loads `archiver` and registers `zip-encrypted` only when assembling a DSAR archive.
   */
  private getArchiver(): typeof import('archiver') {
    const archiverModule =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('archiver') as typeof import('archiver') & {
        default?: typeof import('archiver');
      };
    const resolvedArchiver = archiverModule.default ?? archiverModule;

    if (!resolvedArchiver.isRegisteredFormat('zip-encrypted')) {
      const zipEncryptedModule =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('archiver-zip-encrypted') as unknown as {
          default?: unknown;
        };
      resolvedArchiver.registerFormat(
        'zip-encrypted',
        (zipEncryptedModule.default ?? zipEncryptedModule) as Parameters<
          typeof resolvedArchiver.registerFormat
        >[1],
      );
    }

    return resolvedArchiver;
  }

  /**
   * Processes DSAR export requests routed from `DsarExportDispatcherService`.
   *
   * @param data - Job payload containing exportId, userId, and optional encryption passphrase.
   * @param messageId - Pub/Sub message ID for tracing.
   */
  async handleDsarExportRequested(
    data: {
      exportId: string;
      userId: string;
      encryptedPassphrase?: string;
      passphrase?: string;
    },
    messageId: string,
  ): Promise<void> {
    const { exportId, userId, encryptedPassphrase, passphrase } = data;
    const ctx = { exportId, userId, messageId, step: 'pubsub_dsar_export' };
    this.logger.info('Received DSAR export background job from Pub/Sub', ctx);

    const resolvedPassphrase = encryptedPassphrase
      ? ((await this.identityCryptoService.decryptText(
          encryptedPassphrase,
          CRYPTO_AAD.DSAR_PASSPHRASE,
        )) ?? undefined)
      : passphrase;

    await this.processExport(exportId, userId, resolvedPassphrase);
  }

  /**
   * Executes the end-to-end data extraction, decryption, ZIP archive streaming,
   * Cloud Storage upload, and domain event notification.
   *
   * Modular design: Can be invoked either via Pub/Sub push listener or a Cloud Run Job runner.
   *
   * @param exportId - ULID of the DsarExport database record.
   * @param userId - ULID of the user.
   * @param passphrase - Passphrase for AES-256 ZIP encryption.
   */
  async processExport(
    exportId: string,
    userId: string,
    passphrase?: string,
  ): Promise<void> {
    const ctx = { exportId, userId, step: 'process_export' };

    // 1. Idempotency Check & State Transition
    const existing = await this.prisma.dsarExport.findUnique({
      where: { id: exportId },
      select: { status: true },
    });

    if (!existing) {
      this.logger.warn('DSAR export record not found; terminating job', ctx);
      return;
    }

    if (existing.status === DsarExportStatus.COMPLETED) {
      this.logger.info(
        'DSAR export job already completed; ignoring redundant trigger',
        ctx,
      );
      return;
    }

    await this.prisma.dsarExport.update({
      where: { id: exportId },
      data: { status: DsarExportStatus.PROCESSING },
    });

    try {
      this.logger.info('Starting multi-store personal data extraction', ctx);

      // 2. Extract Data in Bounded Chunks to protect connection pool headroom
      // Chunk 1: Account Core, Identity & Devices
      const [userWithProfile, identities, credentials, devices] =
        await Promise.all([
          this.extractUserAndProfile(userId),
          this.extractIdentities(userId),
          this.prisma.authCredential.findMany({
            where: { userId },
            select: {
              type: true,
              valueMasked: true,
              isPrimary: true,
              createdAt: true,
            },
          }),
          this.prisma.device.findMany({
            where: { userId },
            select: {
              platform: true,
              deviceId: true,
              appVersion: true,
              isActive: true,
              createdAt: true,
            },
          }),
        ]);

      // Chunk 2: Subscriptions, Orders, Transactions & Credits
      const [subscriptions, paymentOrders, transactions, creditLedger] =
        await Promise.all([
          this.prisma.userSubscription.findMany({
            where: { userId },
            select: {
              plan: { select: { name: true } },
              status: true,
              storePlatform: true,
              currentPeriodStart: true,
              currentPeriodEnd: true,
              autoRenewing: true,
              pricePaid: true,
              currencyCode: true,
              countryCode: true,
              cancelledAt: true,
              expiresAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.paymentOrder.findMany({
            where: { userId },
            select: {
              plan: { select: { name: true } },
              amount: true,
              originalAmount: true,
              discountAmount: true,
              currency: true,
              gateway: true,
              status: true,
              gatewayOrderId: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.transaction.findMany({
            where: { userId },
            select: {
              gateway: true,
              gatewayTransactionId: true,
              type: true,
              status: true,
              channel: true,
              productId: true,
              creditsGranted: true,
              amount: true,
              currency: true,
              occurredAt: true,
              createdAt: true,
            },
            orderBy: { occurredAt: 'desc' },
          }),
          this.prisma.creditLedger.findMany({
            where: { userId },
            select: {
              amount: true,
              transactionType: true,
              source: true,
              expiresAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'asc' },
          }),
        ]);

      // Chunk 3: Notifications, Consents, Preferences & Social Interactions
      const [
        notifications,
        consents,
        preferences,
        likes,
        matches,
        blocks,
        legalConsents,
      ] = await Promise.all([
        this.prisma.notification.findMany({
          where: { userId },
          select: {
            type: true,
            category: true,
            title: true,
            body: true,
            link: true,
            isRead: true,
            readAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.consentLedger.findMany({
          where: { userId },
          select: {
            channel: true,
            consentGranted: true,
            source: true,
            ipAddress: true,
            userAgent: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.notificationPreference.findUnique({
          where: { userId },
          select: {
            pushEnabled: true,
            whatsappEnabled: true,
            smsEnabled: true,
            emailEnabled: true,
            updatedAt: true,
          },
        }),
        this.prisma.like.findMany({
          where: { senderUserId: userId },
          select: {
            intent: true,
            status: true,
            label: true,
            createdAt: true,
            expiresAt: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.match.findMany({
          where: { OR: [{ userOneId: userId }, { userTwoId: userId }] },
          select: {
            status: true,
            matchedAt: true,
            updatedAt: true,
          },
          orderBy: { matchedAt: 'desc' },
        }),
        this.prisma.block.findMany({
          where: { blockerUserId: userId },
          select: {
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.userLegalConsent.findMany({
          where: { userId },
          select: {
            documentType: true,
            version: true,
            context: true,
            platform: true,
            ipAddress: true,
            userAgent: true,
            acceptedAt: true,
          },
          orderBy: { acceptedAt: 'desc' },
        }),
      ]);

      // Chunk 4: External Datastores (Supabase Chat History & BigQuery Audit Logs)
      const [chatRooms, auditLogs] = await Promise.all([
        this.chatsService.exportChatHistory(userId),
        this.bigQueryAuditService.queryUserAuditLogs(userId),
      ]);

      this.logger.info('Extracted personal data across all datastores', {
        ...ctx,
        chatRoomsCount: chatRooms.length,
        auditLogsCount: auditLogs.length,
      });

      // 3. Prepare Archive & Streaming Pipeline to Google Cloud Storage
      const destinationPath = `exports/${userId}/${exportId}.zip`;
      const passThrough = new PassThrough();
      const hash = createHash('sha256');
      let fileSizeBytes = 0;

      passThrough.on('data', (chunk: Buffer) => {
        fileSizeBytes += chunk.length;
        hash.update(chunk);
      });

      const gcsWriteStream = this.storageService.createWriteStream(
        this.bucketName,
        destinationPath,
        'application/zip',
        { userId, exportId },
      );

      const uploadPromise = new Promise<void>((resolve, reject) => {
        gcsWriteStream.on('finish', () => resolve());
        gcsWriteStream.on('error', (err) => reject(err));
        passThrough.on('error', (err) => reject(err));
      });

      passThrough.pipe(gcsWriteStream);

      // Create streaming ZIP archive (password-protected if passphrase provided)
      const archiver = this.getArchiver();
      let archive: Archiver;
      if (passphrase) {
        archive = archiver.create('zip-encrypted', {
          zlib: { level: 9 },
          encryptionMethod: DsarExportWorkerService.ENCRYPTION_METHOD,
          password: passphrase,
        } as ArchiverOptions);
      } else {
        archive = archiver.create('zip', {
          zlib: { level: 9 },
        });
      }

      archive.on('error', (err) => {
        passThrough.destroy(err);
      });

      archive.pipe(passThrough);

      // 4. Assemble Archive Files (sanitized via DsarExportMapper)
      archive.append(
        JSON.stringify(
          DsarExportMapper.toProfileExport(userWithProfile),
          null,
          2,
        ),
        { name: 'profile.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toIdentitiesExport(identities, credentials),
          null,
          2,
        ),
        { name: 'identities.json' },
      );

      archive.append(
        JSON.stringify(DsarExportMapper.toDevicesExport(devices), null, 2),
        { name: 'devices.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toSubscriptionsExport(subscriptions),
          null,
          2,
        ),
        { name: 'subscriptions.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toOrdersAndTransactionsExport(
            paymentOrders,
            transactions,
          ),
          null,
          2,
        ),
        { name: 'orders_and_transactions.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toCreditLedgerExport(creditLedger),
          null,
          2,
        ),
        { name: 'credits_ledger.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toNotificationsExport(notifications),
          null,
          2,
        ),
        { name: 'notifications.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toConsentsAndPreferencesExport(
            consents,
            preferences,
          ),
          null,
          2,
        ),
        { name: 'consents_and_preferences.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toLegalConsentsExport(legalConsents),
          null,
          2,
        ),
        { name: 'legal_agreements_history.json' },
      );

      archive.append(
        JSON.stringify(
          DsarExportMapper.toInteractionsExport(likes, matches, blocks),
          null,
          2,
        ),
        { name: 'interactions.json' },
      );

      // Append individual chat room transcripts with sequential archive-local filenames
      const chatFileNames: string[] = [];
      for (let index = 0; index < chatRooms.length; index++) {
        const conversationNumber = index + 1;
        const fileName = `chats/conversation_${conversationNumber}.json`;
        chatFileNames.push(fileName);
        archive.append(
          JSON.stringify(
            DsarExportMapper.toChatRoomExport(
              chatRooms[index],
              conversationNumber,
            ),
            null,
            2,
          ),
          { name: fileName },
        );
      }

      archive.append(
        JSON.stringify(DsarExportMapper.toAuditLogsExport(auditLogs), null, 2),
        { name: 'audit_logs.json' },
      );

      // Append manifest and README documentation
      const now = new Date();
      const expiresAt = new Date(
        now.getTime() + this.retentionDays * 24 * 60 * 60 * 1000,
      );

      const manifest = DsarExportMapper.toManifestExport({
        exportId,
        generatedAt: now,
        expiresAt,
        isEncrypted: Boolean(passphrase),
        files: [
          'manifest.json',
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
          'audit_logs.json',
          'README.txt',
          ...chatFileNames,
        ],
      });

      archive.append(JSON.stringify(manifest, null, 2), {
        name: 'manifest.json',
      });

      const readmeContent = `BreathAway Personal Data Archive
=================================
Export Reference: ${exportId}
Generated At:     ${now.toUTCString()}
Expires At:       ${expiresAt.toUTCString()}
Archive Type:     ${passphrase ? 'Password-Protected ZIP (AES-256)' : 'Standard ZIP'}

This archive contains a machine-readable export of all personal data
associated with your BreathAway account in accordance with GDPR Article 15/20
and CCPA § 1798.110.

${
  passphrase
    ? `Decryption Instructions:
------------------------
This archive is encrypted and password-protected. When extracting files using
your operating system (macOS Archive Utility, Windows Explorer, iOS Files,
or Linux unzip), you will be prompted for your archive passphrase. Enter the
passphrase you received upon initiating your export request.
`
    : ''
}
File Descriptions:
------------------
- profile.json: Account registration metadata, display names, and demographic details.
- identities.json: Phone numbers, emails, and social identities linked to your account.
- devices.json: Registered mobile and web devices, app versions, and registration status.
- subscriptions.json: Subscription plans, billing cycles, pricing, and status.
- orders_and_transactions.json: Inbound payment orders and gateway transaction records.
- credits_ledger.json: Historical ledger of all credit additions, uses, and expirations.
- notifications.json: In-app notifications history and read receipts.
- consents_and_preferences.json: Marketing/communication consents and notification settings.
- legal_agreements_history.json: Terms of Service, Privacy Policy, and Cancellation Policy consent audit trail.
- interactions.json: Sent likes, matches, and blocks (counterpart PII redacted).
- chats/conversation_*.json: Decrypted transcripts of chat conversations you participated in.
- audit_logs.json: Security, authentication, and compliance audit trail.

Security Notice:
----------------
This export file will be automatically purged from Cloud Storage on:
${expiresAt.toUTCString()}.

If you have any questions or concerns regarding your privacy or personal data,
please contact the BreathAway Privacy Team at privacy@breathaway.app.
`;

      archive.append(readmeContent, { name: 'README.txt' });

      // Finalize and await upload stream completion
      await archive.finalize();
      await uploadPromise;

      const checksumSha256 = hash.digest('hex');

      this.logger.info('Completed DSAR archive upload to Cloud Storage', {
        ...ctx,
        fileSizeBytes,
        checksumSha256,
        destinationPath,
      });

      // 5. Update Database Record to COMPLETED
      await this.prisma.dsarExport.update({
        where: { id: exportId },
        data: {
          status: DsarExportStatus.COMPLETED,
          storagePath: destinationPath,
          fileSizeBytes: BigInt(fileSizeBytes),
          checksumSha256,
          completedAt: now,
          expiresAt,
        },
      });

      this.emitAuditLog({
        actionType: AuditActionType.DSAR_EXPORT_COMPLETED,
        userId,
        resourceId: exportId,
        actorType: AuditActorType.SYSTEM,
        metadata: {
          fileSizeBytes,
          expiresAt: expiresAt.toISOString(),
        },
      });

      // 6. Emit Decoupled Domain Event
      this.eventEmitter.emit(
        DSAR_EXPORT_COMPLETED_EVENT,
        new DsarExportCompletedEvent(userId, exportId, expiresAt),
      );

      this.logger.info('Emitted DSAR_EXPORT_COMPLETED_EVENT', ctx);
    } catch (err: unknown) {
      this.logger.error('Failed to process DSAR export job', {
        step: 'process_export_failure',
        userId,
        exportId,
        err: serializeError(err),
      });

      await this.prisma.dsarExport.update({
        where: { id: exportId },
        data: {
          status: DsarExportStatus.FAILED,
          errorMessage:
            err instanceof Error
              ? err.message
              : 'Unknown export processing error',
          completedAt: new Date(),
        },
      });

      this.emitAuditLog({
        actionType: AuditActionType.DSAR_EXPORT_FAILED,
        userId,
        resourceId: exportId,
        actorType: AuditActorType.SYSTEM,
      });
    }
  }

  /**
   * Extracts user account metadata and decrypts AES-256-GCM encrypted `UserProfile` fields
   * (`firstName`, `lastName`) for the DSAR JSON bundle.
   *
   * @param userId - ULID of the exporting user.
   * @returns Plaintext account/profile summary, or `null` if the user no longer exists.
   */
  private async extractUserAndProfile(
    userId: string,
  ): Promise<RawDsarUserProfileInput | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        countryCode: true,
        createdAt: true,
        profile: {
          select: {
            firstName: true,
            lastName: true,
            dateOfBirth: true,
            gender: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });

    if (!user) {
      return null;
    }

    let firstName = '';
    let lastName: string | null = null;

    if (user.profile?.firstName) {
      firstName =
        (await this.identityCryptoService.decryptText(
          user.profile.firstName,
          CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
        )) ?? '';
    }
    if (user.profile?.lastName) {
      lastName = await this.identityCryptoService.decryptText(
        user.profile.lastName,
        CRYPTO_AAD.USER_PROFILE_LAST_NAME,
      );
    }

    return {
      countryCode: user.countryCode,
      createdAt: user.createdAt,
      profile: user.profile
        ? {
            firstName,
            lastName,
            dateOfBirth: user.profile.dateOfBirth,
            gender: user.profile.gender,
            createdAt: user.profile.createdAt,
            updatedAt: user.profile.updatedAt,
          }
        : null,
    };
  }

  /**
   * Extracts all linked identities for the user and decrypts their verified/stored
   * public values and platform IDs for DSAR portability.
   *
   * @param userId - ULID of the exporting user.
   * @returns Array of decrypted user identity records.
   */
  private async extractIdentities(
    userId: string,
  ): Promise<RawDsarIdentityInput[]> {
    const identities = await this.prisma.identity.findMany({
      where: { userId },
      select: {
        type: true,
        isVerified: true,
        verifiedAt: true,
        createdAt: true,
        publicValueCiphertext: true,
        publicValueIv: true,
        publicValueTag: true,
        publicValueWrappedKey: true,
        publicValueKeyId: true,
        platformIdCiphertext: true,
        platformIdIv: true,
        platformIdTag: true,
        platformIdWrappedKey: true,
        platformIdKeyId: true,
      },
    });

    const decrypted: RawDsarIdentityInput[] = [];

    for (const identity of identities) {
      let identifier: string | null = null;
      let platformId: string | null = null;

      try {
        identifier = await this.identityCryptoService.decryptPublicValue({
          publicValueCiphertext: identity.publicValueCiphertext,
          publicValueIv: identity.publicValueIv,
          publicValueTag: identity.publicValueTag,
          publicValueWrappedKey: identity.publicValueWrappedKey,
          publicValueKeyId: identity.publicValueKeyId,
        });
      } catch {
        identifier = '[Decryption failed]';
      }

      if (
        identity.platformIdCiphertext &&
        identity.platformIdIv &&
        identity.platformIdTag &&
        identity.platformIdWrappedKey &&
        identity.platformIdKeyId
      ) {
        try {
          platformId = await this.identityCryptoService.decryptPlatformId({
            platformIdCiphertext: identity.platformIdCiphertext,
            platformIdIv: identity.platformIdIv,
            platformIdTag: identity.platformIdTag,
            platformIdWrappedKey: identity.platformIdWrappedKey,
            platformIdKeyId: identity.platformIdKeyId,
          });
        } catch {
          platformId = '[Decryption failed]';
        }
      }

      decrypted.push({
        type: identity.type,
        identifier,
        platformId,
        isVerified: identity.isVerified,
        verifiedAt: identity.verifiedAt,
        createdAt: identity.createdAt,
      });
    }

    return decrypted;
  }
}
