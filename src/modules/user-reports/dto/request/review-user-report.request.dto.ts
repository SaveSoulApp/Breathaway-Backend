import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserReportStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import { UserModerationAction } from '../../enums';

/**
 * Payload for `PATCH /admin/user-reports/:id` to update report triage status
 * and optionally suspend or ban the reported user atomically.
 */
export class ReviewUserReportRequestDto {
  @ApiProperty({
    enum: UserReportStatus,
    enumName: 'UserReportStatus',
    description:
      'Updated moderation status (UNDER_REVIEW, RESOLVED_ACTION_TAKEN, or DISMISSED)',
    example: UserReportStatus.RESOLVED_ACTION_TAKEN,
  })
  @IsEnum(UserReportStatus)
  status: UserReportStatus;

  @ApiPropertyOptional({
    description: 'Internal moderation notes documenting the investigation',
    maxLength: 2000,
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  reviewNotes?: string;

  @ApiPropertyOptional({
    enum: UserModerationAction,
    enumName: 'UserModerationAction',
    default: UserModerationAction.NONE,
    description:
      'Optional account enforcement action applied to the reported user',
  })
  @IsOptional()
  @IsEnum(UserModerationAction)
  moderationAction?: UserModerationAction = UserModerationAction.NONE;

  @ApiPropertyOptional({
    description:
      'Optional ISO-8601 expiry timestamp when moderationAction is SUSPEND; omit for indefinite suspension',
    example: '2027-01-15T00:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  suspendedUntil?: string;

  @ApiPropertyOptional({
    description:
      'Optional reason stored on User.statusReason when applying SUSPEND or BAN',
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  statusReason?: string;
}
