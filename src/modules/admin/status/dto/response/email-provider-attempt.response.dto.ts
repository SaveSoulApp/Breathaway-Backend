import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

import { EmailVerificationProvider } from '../../enums';

/**
 * Per-provider dispatch attempt telemetry during email verification.
 */
export class EmailProviderAttemptResponseDto {
  @ApiProperty({
    description: 'Email provider attempted',
    enum: EmailVerificationProvider,
    example: EmailVerificationProvider.RESEND,
  })
  @Expose()
  provider: EmailVerificationProvider;

  @ApiProperty({
    description: 'Whether this provider accepted the rendered email',
    example: true,
  })
  @Expose()
  success: boolean;

  @ApiPropertyOptional({
    description: 'Error detail if this provider failed',
    example: 'Email delivery failed (HTTP 403): Invalid API key',
  })
  @Expose()
  error?: string;

  @ApiPropertyOptional({
    description: 'Resolved sender email address used for this attempt',
    example: 'no-reply@breathaway.in',
  })
  @Expose()
  fromAddress?: string;

  @ApiPropertyOptional({
    description: 'Upstream provider HTTP status code returned for this attempt',
    example: 201,
  })
  @Expose()
  httpStatus?: number;

  @ApiPropertyOptional({
    description: 'Provider message identifier returned on accepted dispatch',
    example: 're_abc123',
  })
  @Expose()
  messageId?: string;
}
