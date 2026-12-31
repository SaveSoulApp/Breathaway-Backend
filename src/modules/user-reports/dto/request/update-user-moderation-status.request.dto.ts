import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/**
 * Payload for `PATCH /admin/users/:userId/status` allowing administrators
 * to suspend, permanently ban, or reactivate a user account.
 */
export class UpdateUserModerationStatusRequestDto {
  @ApiProperty({
    enum: UserStatus,
    enumName: 'UserStatus',
    description: 'Target lifecycle moderation status for the user account',
    example: UserStatus.SUSPENDED,
  })
  @IsEnum(UserStatus)
  status: UserStatus;

  @ApiPropertyOptional({
    description:
      'Optional ISO-8601 expiry timestamp when status is SUSPENDED; ignored for ACTIVE/BANNED',
    example: '2027-01-15T00:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  suspendedUntil?: string;

  @ApiPropertyOptional({
    description: 'Operational reason recorded on the account moderation fields',
    maxLength: 512,
    example: 'Repeated harassment reported by multiple users',
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  statusReason?: string;
}
