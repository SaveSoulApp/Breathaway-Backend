import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

import type { PlaceholderValueType } from '@modules/notifications/interfaces/template-placeholder.interface';

/**
 * Metadata describing a single placeholder key expected by a notification template.
 */
export class TemplatePlaceholderResponseDto {
  @ApiProperty({
    description: 'Placeholder key name expected in the placeholders payload',
    example: 'name',
  })
  @Expose()
  key: string;

  @ApiProperty({
    description: 'Human-readable field label for admin UI rendering',
    example: 'Recipient First Name',
  })
  @Expose()
  label: string;

  @ApiProperty({
    description: 'Expected primitive value type',
    enum: ['string', 'number', 'boolean'],
    example: 'string',
  })
  @Expose()
  type: PlaceholderValueType;

  @ApiProperty({
    description: 'Whether this placeholder must be supplied on verification',
    example: false,
  })
  @Expose()
  required: boolean;

  @ApiProperty({
    description: 'Guidance on how this placeholder renders in the template',
    example: 'Recipient first name injected into body {{1}}.',
  })
  @Expose()
  description: string;

  @ApiPropertyOptional({
    description: 'Example value for UI pre-fill or documentation',
    example: 'Priya',
  })
  @Expose()
  example?: string | number | boolean;

  @ApiPropertyOptional({
    description: 'Fallback value used by the template when omitted',
    example: 'there',
  })
  @Expose()
  defaultValue?: string | number | boolean;

  @ApiPropertyOptional({
    description: 'Optional list of valid enum string values',
    type: [String],
    example: ['PHONE', 'INSTAGRAM'],
  })
  @Expose()
  allowedValues?: readonly string[];
}
