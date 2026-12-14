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
    example: 'Email delivery failed: Request failed with status code 401',
  })
  @Expose()
  error?: string;
}
