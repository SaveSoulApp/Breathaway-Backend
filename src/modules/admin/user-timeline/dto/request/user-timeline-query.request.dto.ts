import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { SortOrder } from '@common/enums';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
} from '../../enums';

function toTrimmedUpperArray(value: unknown): unknown {
  if (Array.isArray(value)) {
    return (value as unknown[])
      .map((item: unknown) =>
        typeof item === 'string' ? item.trim().toUpperCase() : item,
      )
      .filter((item: unknown) => item !== '');
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return value
      .split(',')
      .map((part) => part.trim().toUpperCase())
      .filter(Boolean);
  }
  return value;
}

/**
 * Filter, search, sort, and pagination payload for `POST /api/v1/admin/users/:userId/timeline`.
 */
export class UserTimelineQueryRequestDto {
  @ApiPropertyOptional({
    description: 'Page number (1-indexed)',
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
    description: 'Number of top-level timeline events per page',
    default: 30,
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
  limit?: number = 30;

  @ApiPropertyOptional({
    enum: SortOrder,
    enumName: 'SortOrder',
    default: SortOrder.DESC,
    description:
      'Sort order by event timestamp (DESC = latest first, ASC = oldest first)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEnum(SortOrder)
  sortOrder?: SortOrder = SortOrder.DESC;

  @ApiPropertyOptional({
    description:
      'Inclusive start date/timestamp bound (UTC ISO-8601 date YYYY-MM-DD or full timestamp)',
    example: '2026-01-01T00:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description:
      'Inclusive end date/timestamp bound (UTC ISO-8601 date YYYY-MM-DD or full timestamp)',
    example: '2026-12-31T23:59:59.999Z',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;

  @ApiPropertyOptional({
    enum: TimelineCategory,
    enumName: 'TimelineCategory',
    isArray: true,
    description: 'Filter timeline events to specific domain categories',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => toTrimmedUpperArray(value))
  @IsArray()
  @IsEnum(TimelineCategory, { each: true })
  categories?: TimelineCategory[];

  @ApiPropertyOptional({
    enum: TimelineEventType,
    enumName: 'TimelineEventType',
    isArray: true,
    description: 'Filter timeline events to specific event types',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => toTrimmedUpperArray(value))
  @IsArray()
  @IsEnum(TimelineEventType, { each: true })
  eventTypes?: TimelineEventType[];

  @ApiPropertyOptional({
    enum: TimelineActorType,
    enumName: 'TimelineActorType',
    isArray: true,
    description: 'Filter timeline events by initiating actor type',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => toTrimmedUpperArray(value))
  @IsArray()
  @IsEnum(TimelineActorType, { each: true })
  actorTypes?: TimelineActorType[];

  @ApiPropertyOptional({
    description:
      'Case-insensitive keyword, ID, or masked identifier search across titles, summaries, resource IDs, correlation IDs, and safe metadata',
    maxLength: 120,
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;

  @ApiPropertyOptional({
    description:
      'Include raw in-app Notification inbox rows under COMMUNICATIONS (WhatsApp delivery failures are always included)',
    default: false,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return value;
  })
  @IsBoolean()
  includeNotifications?: boolean = false;
}
