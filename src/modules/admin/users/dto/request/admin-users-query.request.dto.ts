import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

import { SortOrder } from '@common/enums';

import { AdminUserStatusFilter } from '../../enums';

/**
 * Query parameters for `GET /admin/users`; all fields are optional and
 * combine as AND filters.
 */
export class AdminUsersQueryRequestDto {
  @ApiPropertyOptional({ description: 'Page number', default: 1, minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Transform(({ value }: { value: string }) => parseInt(value, 10))
  page?: number = 1;

  @ApiPropertyOptional({
    description: 'Number of users per page (e.g., 30 or 50)',
    default: 30,
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Transform(({ value }: { value: string }) => parseInt(value, 10))
  limit?: number = 30;

  @ApiPropertyOptional({
    description:
      'Complete phone number for exact HMAC lookup (E.164 like +919876543210, or national digits combined with countryCode)',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  phoneNumber?: string;

  @ApiPropertyOptional({
    description:
      'Last 4 digits of the phone number matched against masked credentials (e.g. 3210)',
    minLength: 4,
    maxLength: 4,
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Matches(/^\d{4}$/, {
    message: 'phoneLast4 must be exactly 4 numeric digits',
  })
  phoneLast4?: string;

  @ApiPropertyOptional({
    description:
      'ISO 3166-1 alpha-2 country code (e.g. IN, US). Acts as dialing code when paired with a national phoneNumber, or filters users by country.',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @Length(2, 2, { message: 'countryCode must be a 2-letter ISO country code' })
  countryCode?: string;

  @ApiPropertyOptional({
    description: 'Filter by user ULID (exact or prefix match)',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  userId?: string;

  @ApiPropertyOptional({
    enum: AdminUserStatusFilter,
    default: AdminUserStatusFilter.ALL,
    description:
      'Filter by account lifecycle status (ALL includes active, soft-deleted, and incomplete accounts)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsEnum(AdminUserStatusFilter)
  status?: AdminUserStatusFilter = AdminUserStatusFilter.ALL;

  @ApiPropertyOptional({
    description: 'Filter by joined date from (UTC ISO8601)',
  })
  @IsOptional()
  @IsISO8601()
  joinedFrom?: string;

  @ApiPropertyOptional({
    description: 'Filter by joined date to (UTC ISO8601)',
  })
  @IsOptional()
  @IsISO8601()
  joinedTo?: string;

  @ApiPropertyOptional({
    enum: SortOrder,
    default: SortOrder.DESC,
    description: 'Sort order by join date (createdAt)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEnum(SortOrder)
  sortOrder?: SortOrder = SortOrder.DESC;
}
