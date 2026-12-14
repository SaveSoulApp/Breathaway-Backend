import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import { CredentialSource } from '../../enums';

/**
 * Diagnostic result returned after attempting a live WhatsApp verification send.
 */
export class VerifyWhatsAppStatusResponseDto {
  @ApiProperty({
    description:
      'Whether the WhatsApp provider accepted the verification message',
    example: true,
  })
  @Expose()
  success: boolean;

  @ApiProperty({
    description: 'Verified WhatsApp template identifier',
    enum: NotificationType,
    example: NotificationType.LIKE_RECEIVED,
  })
  @Expose()
  templateId: NotificationType;

  @ApiProperty({
    description: 'Canonical Meta template name dispatched to LiteApp',
    example: 'breathaway_someone_liked_you_v3',
  })
  @Expose()
  templateName: string;

  @ApiProperty({
    description: 'Language code sent to the WhatsApp adapter',
    example: 'en',
  })
  @Expose()
  language: string;

  @ApiProperty({
    description: 'Masked recipient phone number',
    example: '91****3210',
  })
  @Expose()
  recipient: string;

  @ApiProperty({
    description: 'Source used to resolve the WhatsApp API credential',
    enum: CredentialSource,
    example: CredentialSource.GCP_SECRET_MANAGER,
  })
  @Expose()
  credentialSource: CredentialSource;

  @ApiPropertyOptional({
    description: 'Provider message ID (wamid) when accepted',
    example: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgS...',
  })
  @Expose()
  messageId?: string;

  @ApiPropertyOptional({
    description: 'Acceptance status reported by the WhatsApp provider',
    example: 'accepted',
  })
  @Expose()
  providerStatus?: string;

  @ApiPropertyOptional({
    description: 'Whether the provider marked the send status as terminal',
    example: false,
  })
  @Expose()
  final?: boolean;

  @ApiPropertyOptional({
    description:
      'Provider error classification or code when verification failed',
    example: '401',
  })
  @Expose()
  errorCode?: string;

  @ApiPropertyOptional({
    description:
      'Human-readable diagnostic error message when verification failed',
    example: 'LiteApp WhatsApp delivery failed: Unauthorized',
  })
  @Expose()
  errorMessage?: string;

  @ApiProperty({
    description: 'UTC ISO timestamp when verification completed',
    example: '2026-12-14T17:50:00.000Z',
  })
  @Expose()
  checkedAt: string;
}
