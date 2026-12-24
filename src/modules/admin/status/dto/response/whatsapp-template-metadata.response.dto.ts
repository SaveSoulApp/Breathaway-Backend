import { ApiProperty } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import { TemplatePlaceholderResponseDto } from './template-placeholder.response.dto';

/**
 * WhatsApp template entry and its placeholder schema returned to admin UIs.
 */
export class WhatsAppTemplateMetadataResponseDto {
  @ApiProperty({
    description: 'Domain template identifier used in verification requests',
    enum: NotificationType,
    example: NotificationType.LIKE_RECEIVED_WITH_HINT,
  })
  @Expose()
  templateId: NotificationType;

  @ApiProperty({
    description: 'Canonical Meta-approved template name registered in LiteApp',
    example: 'breathaway_someone_liked_you_hint_v2',
  })
  @Expose()
  templateName: string;

  @ApiProperty({
    description: 'Template language code',
    example: 'en',
  })
  @Expose()
  language: string;

  @ApiProperty({
    description: 'Human-readable summary of the template purpose',
  })
  @Expose()
  description: string;

  @ApiProperty({
    description: 'Ordered placeholder definitions expected by this template',
    type: [TemplatePlaceholderResponseDto],
  })
  @Expose()
  @Type(() => TemplatePlaceholderResponseDto)
  placeholders: TemplatePlaceholderResponseDto[];
}
