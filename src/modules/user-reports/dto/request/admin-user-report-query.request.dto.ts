import { ApiPropertyOptional } from '@nestjs/swagger';
import { UserReportReason, UserReportStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { SortOrder } from '@common/enums';
import { ULID_PATTERN } from '@common/pipes';

/**
 * Filter and pagination parameters for `GET /admin/user-reports`.
 */
export class AdminUserReportQueryRequestDto {
  @ApiPropertyOptional({
    description: 'Page number (1-based)',
    default: 1,
    minimum: 1,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({
    description: 'Items per page',
    default: 20,
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({
    enum: UserReportStatus,
    enumName: 'UserReportStatus',
    description: 'Filter by moderation status',
  })
  @IsOptional()
  @IsEnum(UserReportStatus)
  status?: UserReportStatus;

  @ApiPropertyOptional({
    enum: UserReportReason,
    enumName: 'UserReportReason',
    description: 'Filter by report reason',
  })
  @IsOptional()
  @IsEnum(UserReportReason)
  reason?: UserReportReason;

  @ApiPropertyOptional({
    description: 'Filter by reporter user ULID',
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(ULID_PATTERN, {
    message: 'reporterUserId must be a valid ULID',
  })
  reporterUserId?: string;

  @ApiPropertyOptional({
    description: 'Filter by reported user ULID',
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(ULID_PATTERN, {
    message: 'reportedUserId must be a valid ULID',
  })
  reportedUserId?: string;

  @ApiPropertyOptional({
    enum: SortOrder,
    enumName: 'SortOrder',
    default: SortOrder.ASC,
    description:
      'Sort order by createdAt (oldest-first triage queue by default)',
  })
  @IsOptional()
  @IsEnum(SortOrder)
  sortOrder?: SortOrder = SortOrder.ASC;
}
