import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserStatus } from '@prisma/client';
import { Expose } from 'class-transformer';

/**
 * Response returned after updating a user account's moderation status.
 */
export class UserModerationStatusResponseDto {
  @ApiProperty()
  @Expose()
  userId: string;

  @ApiProperty({
    enum: UserStatus,
    enumName: 'UserStatus',
  })
  @Expose()
  status: UserStatus;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  suspendedUntil: Date | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  bannedAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  statusReason: string | null;
}
