import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserReportReason } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

import { ULID_PATTERN } from '@common/pipes';

/**
 * Payload for `POST /user-reports`; identifies the user being reported,
 * the category of abuse, and optional free-text or chat evidence context.
 * The reporter identity is always derived from the authenticated JWT.
 */
export class CreateUserReportRequestDto {
  @ApiProperty({
    description: 'The unique identifier (ULID) of the user being reported',
    example: '01JQ8ZC5X9T7VBN3KDME4RGWFA',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(ULID_PATTERN, {
    message: 'reportedUserId must be a valid ULID',
  })
  reportedUserId: string;

  @ApiProperty({
    enum: UserReportReason,
    enumName: 'UserReportReason',
    description: 'Categorized reason for reporting this user',
    example: UserReportReason.HARASSMENT,
  })
  @IsEnum(UserReportReason)
  reason: UserReportReason;

  @ApiPropertyOptional({
    description: 'Optional user-supplied context describing the incident',
    maxLength: 1000,
    example: 'Sent unsolicited abusive messages repeatedly.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  description?: string;

  @ApiPropertyOptional({
    description: 'Optional ChatRoom UUID where the incident occurred',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID('4')
  roomId?: string;

  @ApiPropertyOptional({
    description: 'Optional Message UUID referenced as evidence',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID('4')
  messageId?: string;
}
