import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

import { EmailType } from '@modules/notifications/enums/email-type.enum';

import { EmailVerificationProvider } from '../../enums';

/**
 * Request payload for verifying live Email delivery using a registered template.
 */
export class VerifyEmailStatusRequestDto {
  @ApiProperty({
    description: 'Recipient email address to receive the verification email',
    example: 'ops-verify@breathaway.app',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  email: string;

  @ApiProperty({
    description: 'Registered Email template identifier from EMAIL_TEMPLATE_MAP',
    enum: EmailType,
    example: EmailType.WELCOME,
  })
  @IsEnum(EmailType)
  templateId: EmailType;

  @ApiPropertyOptional({
    description:
      'Key-value map of template placeholder values matching the selected template schema',
    type: 'object',
    additionalProperties: true,
    example: { name: 'Priya', ctaUrl: '/explore' },
  })
  @IsObject()
  @IsOptional()
  placeholders?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Optional specific email provider to test directly; omits to run the configured EMAIL_PROVIDERS failover chain',
    enum: EmailVerificationProvider,
    example: EmailVerificationProvider.RESEND,
  })
  @IsEnum(EmailVerificationProvider)
  @IsOptional()
  provider?: EmailVerificationProvider;

  @ApiPropertyOptional({
    description:
      'Optional per-provider HTTP timeout override in milliseconds (500–30000). Defaults to 3000ms for failover chains or 5000ms for single-provider checks.',
    example: 3000,
    minimum: 500,
    maximum: 30000,
  })
  @Type(() => Number)
  @IsInt()
  @Min(500)
  @Max(30000)
  @IsOptional()
  timeoutMs?: number;

  @ApiPropertyOptional({
    description:
      'When true, bypasses the in-memory Secret Manager cache to force a live read of newly rotated credentials.',
    example: false,
  })
  @IsBoolean()
  @IsOptional()
  refreshCredentials?: boolean;
}
