import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class AdminUserSecurityResponseDto {
  @ApiProperty({ description: 'AdminUser ULID' })
  @Expose()
  id: string;

  @ApiPropertyOptional({
    description: 'Bound Google OIDC subject ID, or null if not yet signed in',
    nullable: true,
  })
  @Expose()
  adminSub: string | null;

  @ApiProperty({ description: 'Normalized administrator email address' })
  @Expose()
  email: string;

  @ApiPropertyOptional({
    description: 'Administrator display name',
    nullable: true,
  })
  @Expose()
  displayName: string | null;

  @ApiProperty({ description: 'Whether the administrator account is active' })
  @Expose()
  isActive: boolean;

  @ApiProperty({ description: 'Whether TOTP 2FA is enrolled and enabled' })
  @Expose()
  totpEnabled: boolean;

  @ApiPropertyOptional({
    description: 'Timestamp when TOTP was enrolled',
    nullable: true,
  })
  @Expose()
  totpEnrolledAt: Date | null;

  @ApiPropertyOptional({
    description: 'Timestamp of last verified TOTP or backup code usage',
    nullable: true,
  })
  @Expose()
  totpLastUsedAt: Date | null;

  @ApiProperty({ description: 'Number of unused backup codes remaining' })
  @Expose()
  backupCodesRemaining: number;

  @ApiPropertyOptional({
    description: 'Lockout expiration timestamp if currently locked out',
    nullable: true,
  })
  @Expose()
  totpLockedUntil: Date | null;

  @ApiPropertyOptional({
    description: 'Email of the administrator who added this user',
    nullable: true,
  })
  @Expose()
  addedByEmail: string | null;

  @ApiProperty({ description: 'Record creation timestamp' })
  @Expose()
  createdAt: Date;

  @ApiProperty({ description: 'Record last update timestamp' })
  @Expose()
  updatedAt: Date;
}
