import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

/**
 * Single user row returned by the admin users directory endpoint (`GET /admin/users`).
 *
 * Intentionally does not extend `BaseAuditExcludeDto` so `joinedAt` (mapped from `User.createdAt`)
 * is explicitly exposed alongside decrypted identity and profile fields.
 */
export class AdminUserListItemResponseDto {
  @ApiProperty({ description: 'User ULID' })
  @Expose()
  id: string;

  @ApiPropertyOptional({
    description: 'Decrypted E.164 phone number, or null if unavailable',
    nullable: true,
  })
  @Expose()
  phoneNumber: string | null;

  @ApiPropertyOptional({
    description: 'Decrypted first name from user profile, or null',
    nullable: true,
  })
  @Expose()
  firstName: string | null;

  @ApiPropertyOptional({
    description: 'Decrypted last name from user profile, or null',
    nullable: true,
  })
  @Expose()
  lastName: string | null;

  @ApiProperty({
    description: 'Timestamp when the user joined (User.createdAt)',
  })
  @Expose()
  joinedAt: Date;

  @ApiPropertyOptional({
    description: 'ISO 3166-1 alpha-2 country code derived at signup, or null',
    nullable: true,
  })
  @Expose()
  countryCode: string | null;

  @ApiProperty({
    description: 'Whether the user account has been soft-deleted',
  })
  @Expose()
  isDeleted: boolean;

  @ApiPropertyOptional({
    description: 'Timestamp when the user account was soft-deleted, or null',
    nullable: true,
  })
  @Expose()
  deletedAt: Date | null;
}
