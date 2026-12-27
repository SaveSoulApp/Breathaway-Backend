import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';

import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

/**
 * Request payload for verifying live WhatsApp delivery using a registered template.
 */
export class VerifyWhatsAppStatusRequestDto {
  @ApiProperty({
    description:
      'Recipient phone number in international format (e.g., +919876543210 or 919876543210)',
    example: '+919876543210',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  phoneNumber: string;

  @ApiProperty({
    description:
      'Registered WhatsApp template identifier from WHATSAPP_TEMPLATE_MAP',
    enum: NotificationType,
    example: NotificationType.LIKE_RECEIVED,
  })
  @IsEnum(NotificationType)
  templateId: NotificationType;

  @ApiPropertyOptional({
    description:
      'Key-value map of template placeholder values matching the selected template schema',
    type: 'object',
    additionalProperties: true,
    example: { name: 'Priya' },
  })
  @IsObject()
  @IsOptional()
  placeholders?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'When true, bypasses the in-memory Secret Manager cache to force a live read of newly rotated credentials.',
    example: false,
  })
  @IsBoolean()
  @IsOptional()
  refreshCredentials?: boolean;
}
