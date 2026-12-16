import { ApiProperty } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { EmailType } from '@modules/notifications/enums/email-type.enum';

import { TemplatePlaceholderResponseDto } from './template-placeholder.response.dto';

/**
 * Email template entry and its placeholder schema returned to admin UIs.
 */
export class EmailTemplateMetadataResponseDto {
  @ApiProperty({
    description: 'Email template identifier used in verification requests',
    enum: EmailType,
    example: EmailType.WELCOME,
  })
  @Expose()
  templateId: EmailType;

  @ApiProperty({
    description: 'Handlebars template filename (without .hbs extension)',
    example: 'welcome',
  })
  @Expose()
  templateFile: string;

  @ApiProperty({
    description: 'Handlebars subject template string',
    example: 'Welcome to BreathAway{{#if name}}, {{name}}{{/if}}! 🌬️',
  })
  @Expose()
  subjectTemplate: string;

  @ApiProperty({
    description: 'Human-readable summary of the email template purpose',
  })
  @Expose()
  description: string;

  @ApiProperty({
    description: 'Placeholder definitions accepted by this email template',
    type: [TemplatePlaceholderResponseDto],
  })
  @Expose()
  @Type(() => TemplatePlaceholderResponseDto)
  placeholders: TemplatePlaceholderResponseDto[];
}
