import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

/**
 * Export payload item for `notifications.json`.
 */
export class DsarNotificationExportDto {
  @ApiProperty({
    description: 'Human-readable notification type',
    example: 'Welcome',
  })
  @Expose()
  type: string;

  @ApiProperty({
    description: 'Human-readable notification category',
    example: 'System',
  })
  @Expose()
  category: string;

  @ApiProperty({
    description: 'Notification title displayed to the user',
    example: 'Welcome to BreathAway',
  })
  @Expose()
  title: string;

  @ApiProperty({
    description: 'Notification message body',
    example: 'Welcome aboard!',
  })
  @Expose()
  body: string;

  @ApiPropertyOptional({
    description: 'Optional destination link associated with the notification',
    example: null,
    nullable: true,
  })
  @Expose()
  link: string | null;

  @ApiProperty({
    description: 'Whether the notification was marked as read',
    example: true,
  })
  @Expose()
  read: boolean;

  @ApiPropertyOptional({
    description: 'Timestamp when the notification was read',
    example: '2026-01-01T01:00:00.000Z',
    nullable: true,
  })
  @Expose()
  readAt: string | null;

  @ApiProperty({
    description: 'Timestamp when the notification was delivered',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  sentAt: string;
}

/**
 * Consent audit entry included inside `consents_and_preferences.json`.
 */
export class DsarConsentHistoryItemExportDto {
  @ApiProperty({
    description: 'Human-readable communication channel',
    example: 'Push notifications',
  })
  @Expose()
  channel: string;

  @ApiProperty({
    description: 'Whether consent was granted (true) or revoked (false)',
    example: false,
  })
  @Expose()
  granted: boolean;

  @ApiProperty({
    description: 'Human-readable method by which consent was recorded',
    example: 'In-app settings toggle',
  })
  @Expose()
  method: string;

  @ApiPropertyOptional({
    description: 'IP address captured when consent was recorded',
    example: '143.13.112.14',
    nullable: true,
  })
  @Expose()
  ipAddress: string | null;

  @ApiPropertyOptional({
    description: 'User-Agent string captured when consent was recorded',
    example: 'Mozilla/5.0',
    nullable: true,
  })
  @Expose()
  userAgent: string | null;

  @ApiProperty({
    description: 'Timestamp when the consent choice was recorded',
    example: '2026-12-26T09:55:02.209Z',
  })
  @Expose()
  recordedAt: string;
}

/**
 * Current notification preferences included inside `consents_and_preferences.json`.
 */
export class DsarNotificationPreferencesExportDto {
  @ApiProperty({
    description: 'Whether push notifications are enabled',
    example: false,
  })
  @Expose()
  push: boolean;

  @ApiProperty({
    description: 'Whether WhatsApp notifications are enabled',
    example: true,
  })
  @Expose()
  whatsapp: boolean;

  @ApiProperty({
    description: 'Whether SMS notifications are enabled',
    example: true,
  })
  @Expose()
  sms: boolean;

  @ApiProperty({
    description: 'Whether email notifications are enabled',
    example: true,
  })
  @Expose()
  email: boolean;

  @ApiProperty({
    description: 'Timestamp when preferences were last modified',
    example: '2026-12-26T09:55:02.201Z',
  })
  @Expose()
  lastUpdatedAt: string;
}

/**
 * Export payload for `consents_and_preferences.json`.
 */
export class DsarConsentsAndPreferencesExportDto {
  @ApiProperty({
    description: 'Chronological audit trail of communication consent changes',
    type: [DsarConsentHistoryItemExportDto],
  })
  @Expose()
  @Type(() => DsarConsentHistoryItemExportDto)
  consentHistory: DsarConsentHistoryItemExportDto[];

  @ApiPropertyOptional({
    description: 'Current channel preferences, or null if not initialized',
    type: DsarNotificationPreferencesExportDto,
    nullable: true,
  })
  @Expose()
  @Type(() => DsarNotificationPreferencesExportDto)
  currentPreferences: DsarNotificationPreferencesExportDto | null;
}

/**
 * Export payload item for `legal_agreements_history.json`.
 */
export class DsarLegalConsentExportDto {
  @ApiProperty({
    description: 'Human-readable legal agreement document name',
    example: 'Terms of Service',
  })
  @Expose()
  document: string;

  @ApiProperty({
    description: 'Version of the legal agreement accepted',
    example: '1.0.0',
  })
  @Expose()
  version: string;

  @ApiProperty({
    description: 'Human-readable acceptance context',
    example: 'Account signup',
  })
  @Expose()
  context: string;

  @ApiProperty({
    description: 'Human-readable device platform used during acceptance',
    example: 'iOS',
  })
  @Expose()
  platform: string;

  @ApiPropertyOptional({
    description: 'IP address captured during agreement acceptance',
    example: '143.13.112.14',
    nullable: true,
  })
  @Expose()
  ipAddress: string | null;

  @ApiPropertyOptional({
    description: 'User-Agent string captured during agreement acceptance',
    example: 'Mozilla/5.0',
    nullable: true,
  })
  @Expose()
  userAgent: string | null;

  @ApiProperty({
    description: 'Timestamp when the agreement was accepted',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  acceptedAt: string;
}

/**
 * Sent like entry included inside `interactions.json`.
 */
export class DsarSentLikeExportDto {
  @ApiProperty({
    description: 'Human-readable relationship intent',
    example: 'Long-term relationship',
  })
  @Expose()
  intent: string;

  @ApiProperty({
    description: 'Human-readable status of the sent like',
    example: 'Pending',
  })
  @Expose()
  status: string;

  @ApiPropertyOptional({
    description: 'Private personal label attached by the user, if any',
    example: 'Met at coffee shop',
    nullable: true,
  })
  @Expose()
  label: string | null;

  @ApiProperty({
    description: 'Timestamp when the like was sent',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  sentAt: string;

  @ApiPropertyOptional({
    description: 'Expiration timestamp for the sent like, if applicable',
    example: null,
    nullable: true,
  })
  @Expose()
  expiresAt: string | null;
}

/**
 * Match entry included inside `interactions.json`.
 */
export class DsarMatchExportDto {
  @ApiProperty({
    description: 'Human-readable match status',
    example: 'Active',
  })
  @Expose()
  status: string;

  @ApiProperty({
    description: 'Timestamp when the match occurred',
    example: '2026-01-02T00:00:00.000Z',
  })
  @Expose()
  matchedAt: string;

  @ApiProperty({
    description: 'Timestamp when the match status was last updated',
    example: '2026-01-02T00:00:00.000Z',
  })
  @Expose()
  lastUpdatedAt: string;

  @ApiProperty({
    description: 'Privacy notice explaining counterpart redaction',
    example: 'Counterpart User (identity redacted)',
  })
  @Expose()
  counterpart: string;
}

/**
 * Block entry included inside `interactions.json`.
 */
export class DsarBlockExportDto {
  @ApiProperty({
    description: 'Timestamp when the block was created',
    example: '2026-01-03T00:00:00.000Z',
  })
  @Expose()
  blockedAt: string;

  @ApiProperty({
    description: 'Human-readable block status',
    example: 'Blocked',
  })
  @Expose()
  status: string;
}

/**
 * Export payload for `interactions.json`.
 */
export class DsarInteractionsExportDto {
  @ApiProperty({
    description: 'Likes sent by the user',
    type: [DsarSentLikeExportDto],
  })
  @Expose()
  @Type(() => DsarSentLikeExportDto)
  likesSent: DsarSentLikeExportDto[];

  @ApiProperty({
    description: 'Matches involving the user (counterpart PII redacted)',
    type: [DsarMatchExportDto],
  })
  @Expose()
  @Type(() => DsarMatchExportDto)
  matches: DsarMatchExportDto[];

  @ApiProperty({
    description: 'Blocks created by the user (counterpart PII redacted)',
    type: [DsarBlockExportDto],
  })
  @Expose()
  @Type(() => DsarBlockExportDto)
  blocks: DsarBlockExportDto[];
}

/**
 * Chat message entry included inside `chats/conversation_<n>.json`.
 */
export class DsarChatMessageExportDto {
  @ApiProperty({
    description: 'Plain-language sender role',
    example: 'You',
    enum: ['You', 'Counterpart'],
  })
  @Expose()
  sender: 'You' | 'Counterpart';

  @ApiProperty({
    description: 'Decrypted message text',
    example: 'Hello there!',
  })
  @Expose()
  content: string;

  @ApiProperty({
    description: 'Timestamp when the message was sent',
    example: '2026-01-02T10:00:00.000Z',
  })
  @Expose()
  sentAt: string;

  @ApiPropertyOptional({
    description: 'Timestamp when the message was read, if read',
    example: null,
    nullable: true,
  })
  @Expose()
  readAt: string | null;
}

/**
 * Export payload for `chats/conversation_<n>.json`.
 */
export class DsarChatRoomExportDto {
  @ApiProperty({
    description: 'Sequential 1-based conversation number within this archive',
    example: 1,
  })
  @Expose()
  conversationNumber: number;

  @ApiProperty({
    description: 'Timestamp when the conversation began',
    example: '2026-01-02T09:55:00.000Z',
  })
  @Expose()
  startedAt: string;

  @ApiProperty({
    description: 'Ordered list of decrypted messages in the conversation',
    type: [DsarChatMessageExportDto],
  })
  @Expose()
  @Type(() => DsarChatMessageExportDto)
  messages: DsarChatMessageExportDto[];
}

/**
 * Export payload item for `audit_logs.json`.
 */
export class DsarAuditLogExportDto {
  @ApiProperty({
    description: 'Human-readable event name',
    example: 'User Login',
  })
  @Expose()
  eventType: string;

  @ApiPropertyOptional({
    description: 'Timestamp when the audit event occurred',
    example: '2026-01-01T00:00:00.000Z',
    nullable: true,
  })
  @Expose()
  occurredAt: string | null;

  @ApiPropertyOptional({
    description:
      'Sanitized event metadata with internal identifiers and trace headers removed',
    type: 'object',
    additionalProperties: true,
    nullable: true,
  })
  @Expose()
  details: Record<string, unknown> | null;
}

/**
 * Export payload for `manifest.json`.
 */
export class DsarManifestExportDto {
  @ApiProperty({
    description: 'User-facing DSAR export request reference',
    example: '01JB0Z9G4K3V8W2N7Q1M9P6R5T',
  })
  @Expose()
  exportReference: string;

  @ApiProperty({
    description: 'ISO 8601 timestamp when the archive was generated',
    example: '2026-12-26T10:00:00.000Z',
  })
  @Expose()
  generatedAt: string;

  @ApiProperty({
    description: 'ISO 8601 timestamp when the archive will be purged',
    example: '2027-01-02T10:00:00.000Z',
  })
  @Expose()
  expiresAt: string;

  @ApiProperty({
    description: 'Archive encryption/packaging format',
    example: 'Password-Protected ZIP Archive (AES-256)',
  })
  @Expose()
  archiveFormat: string;

  @ApiProperty({
    description: 'Applicable legal provisions governing this export',
    example:
      'GDPR Article 15 (Right of Access), GDPR Article 20 (Data Portability), CCPA § 1798.110',
  })
  @Expose()
  legalBasis: string;

  @ApiProperty({
    description: 'Privacy team contact email',
    example: 'privacy@breathaway.app',
  })
  @Expose()
  contact: string;

  @ApiProperty({
    description: 'List of files included in the ZIP archive',
    type: [String],
  })
  @Expose()
  files: string[];
}
