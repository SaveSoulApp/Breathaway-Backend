import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class AdminSecurityStatusResponseDto {
  @ApiProperty({ description: 'AdminUser ULID' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'Normalized administrator email address' })
  @Expose()
  email: string;

  @ApiPropertyOptional({
    description: 'Google OIDC subject ID bound to this administrator',
    nullable: true,
  })
  @Expose()
  adminSub: string | null;

  @ApiPropertyOptional({
    description: 'Display name of the administrator',
    nullable: true,
  })
  @Expose()
  displayName: string | null;

  @ApiProperty({ description: 'Whether this administrator account is active' })
  @Expose()
  isActive: boolean;

  @ApiProperty({ description: 'Whether TOTP 2FA is enrolled and enabled' })
  @Expose()
  totpEnabled: boolean;

  @ApiPropertyOptional({
    description: 'Timestamp when TOTP enrollment was completed',
    nullable: true,
  })
  @Expose()
  totpEnrolledAt: Date | null;

  @ApiPropertyOptional({
    description: 'Timestamp of the last verified TOTP or backup code usage',
    nullable: true,
  })
  @Expose()
  totpLastUsedAt: Date | null;

  @ApiProperty({
    description: 'Count of unused one-time recovery backup codes remaining',
  })
  @Expose()
  backupCodesRemaining: number;

  @ApiProperty({
    description: 'Whether the caller currently has a valid step-up session',
  })
  @Expose()
  hasActiveStepUpSession: boolean;

  @ApiPropertyOptional({
    description: 'Expiration timestamp of the active step-up session, if any',
    nullable: true,
  })
  @Expose()
  stepUpExpiresAt: Date | null;
}
