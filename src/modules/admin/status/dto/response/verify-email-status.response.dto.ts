import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { EmailType } from '@modules/notifications/enums/email-type.enum';

import { CredentialSource, EmailVerificationProvider } from '../../enums';
import { EmailProviderAttemptResponseDto } from './email-provider-attempt.response.dto';

/**
 * Diagnostic result returned after attempting a live Email verification send.
 */
export class VerifyEmailStatusResponseDto {
  @ApiProperty({
    description: 'Whether an email provider accepted the verification email',
    example: true,
  })
  @Expose()
  success: boolean;

  @ApiProperty({
    description: 'Verified email template identifier',
    enum: EmailType,
    example: EmailType.WELCOME,
  })
  @Expose()
  templateId: EmailType;

  @ApiProperty({
    description: 'Masked recipient email address',
    example: 'o••••y@breathaway.app',
  })
  @Expose()
  recipient: string;

  @ApiProperty({
    description:
      'Source used to resolve API credentials for the targeted/active providers',
    enum: CredentialSource,
    example: CredentialSource.GCP_SECRET_MANAGER,
  })
  @Expose()
  credentialSource: CredentialSource;

  @ApiPropertyOptional({
    description: 'Email provider that successfully delivered the message',
    enum: EmailVerificationProvider,
    example: EmailVerificationProvider.BREVO,
  })
  @Expose()
  providerUsed?: EmailVerificationProvider;

  @ApiPropertyOptional({
    description:
      'Resolved sender email address used by the active/final attempt',
    example: 'no-reply@breathaway.in',
  })
  @Expose()
  fromAddress?: string;

  @ApiPropertyOptional({
    description: 'Upstream HTTP status code from the active/final attempt',
    example: 201,
  })
  @Expose()
  httpStatus?: number;

  @ApiPropertyOptional({
    description: 'Provider message identifier when accepted for delivery',
    example: 're_abc123',
  })
  @Expose()
  messageId?: string;

  @ApiProperty({
    description: 'Ordered attempt telemetry for every email provider tried',
    type: [EmailProviderAttemptResponseDto],
  })
  @Expose()
  @Type(() => EmailProviderAttemptResponseDto)
  attempts: EmailProviderAttemptResponseDto[];

  @ApiPropertyOptional({
    description: 'Aggregated diagnostic error message when all attempts fail',
    example:
      '[resend] [Resend] Cannot send email: RESEND_API_KEY is not configured',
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
