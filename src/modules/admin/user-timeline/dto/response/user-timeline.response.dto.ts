import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IdentityType,
  StorePlatform,
  SubscriptionStatus,
  UserStatus,
} from '@prisma/client';
import { Expose, Type } from 'class-transformer';

import { PaginationMeta } from '@common/dto';
import { SortOrder } from '@common/enums';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../../enums';

export class TimelineLinkedIdentitySummaryDto {
  @ApiProperty({ description: 'Identity ULID' })
  @Expose()
  id: string;

  @ApiProperty({ enum: IdentityType, enumName: 'IdentityType' })
  @Expose()
  type: IdentityType;

  @ApiPropertyOptional({
    description: 'Masked identifier value (never raw third-party PII)',
    nullable: true,
  })
  @Expose()
  maskedValue: string | null;

  @ApiProperty()
  @Expose()
  isVerified: boolean;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  verifiedAt: Date | null;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  deletedAt: Date | null;
}

export class TimelineActiveSubscriptionSummaryDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty()
  @Expose()
  planName: string;

  @ApiProperty({ enum: SubscriptionStatus, enumName: 'SubscriptionStatus' })
  @Expose()
  status: SubscriptionStatus;

  @ApiProperty({ enum: StorePlatform, enumName: 'StorePlatform' })
  @Expose()
  storePlatform: StorePlatform;

  @ApiProperty()
  @Expose()
  expiresAt: Date;

  @ApiProperty()
  @Expose()
  autoRenewing: boolean;
}

export class UserTimelineSummaryDto {
  @ApiProperty()
  @Expose()
  userId: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  firstName: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  lastName: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  phoneNumber: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  countryCode: string | null;

  @ApiProperty({ enum: UserStatus, enumName: 'UserStatus' })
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

  @ApiProperty()
  @Expose()
  isDeleted: boolean;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  deletedAt: Date | null;

  @ApiProperty({
    description: 'Real-time FIFO spendable credit balance',
  })
  @Expose()
  currentCreditBalance: number;

  @ApiPropertyOptional({
    type: TimelineActiveSubscriptionSummaryDto,
    nullable: true,
  })
  @Expose()
  @Type(() => TimelineActiveSubscriptionSummaryDto)
  activeSubscription: TimelineActiveSubscriptionSummaryDto | null;

  @ApiProperty({ type: [TimelineLinkedIdentitySummaryDto] })
  @Expose()
  @Type(() => TimelineLinkedIdentitySummaryDto)
  linkedIdentities: TimelineLinkedIdentitySummaryDto[];
}

export class TimelineSourcesStatusDto {
  @ApiProperty({ enum: ['ok', 'unavailable'] })
  @Expose()
  postgres: 'ok' | 'unavailable';

  @ApiProperty({ enum: ['ok', 'unavailable'] })
  @Expose()
  supabase: 'ok' | 'unavailable';

  @ApiProperty({ enum: ['ok', 'unavailable'] })
  @Expose()
  bigquery: 'ok' | 'unavailable';
}

export class AppliedTimelineFiltersDto {
  @ApiProperty({ enum: SortOrder, enumName: 'SortOrder' })
  @Expose()
  sortOrder: SortOrder;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  from: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  to: string | null;

  @ApiProperty({
    enum: TimelineCategory,
    enumName: 'TimelineCategory',
    isArray: true,
  })
  @Expose()
  categories: TimelineCategory[];

  @ApiProperty({
    enum: TimelineEventType,
    enumName: 'TimelineEventType',
    isArray: true,
  })
  @Expose()
  eventTypes: TimelineEventType[];

  @ApiProperty({
    enum: TimelineActorType,
    enumName: 'TimelineActorType',
    isArray: true,
  })
  @Expose()
  actorTypes: TimelineActorType[];

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  search: string | null;

  @ApiProperty()
  @Expose()
  includeNotifications: boolean;
}

export class TimelineItemResponseDto {
  @ApiProperty({ description: 'Deterministic unique event ID' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'UTC timestamp of the event' })
  @Expose()
  occurredAt: Date;

  @ApiProperty({ enum: TimelineCategory, enumName: 'TimelineCategory' })
  @Expose()
  category: TimelineCategory;

  @ApiProperty({ enum: TimelineEventType, enumName: 'TimelineEventType' })
  @Expose()
  eventType: TimelineEventType;

  @ApiProperty({ enum: TimelineActorType, enumName: 'TimelineActorType' })
  @Expose()
  actorType: TimelineActorType;

  @ApiProperty({ enum: TimelineSource, enumName: 'TimelineSource' })
  @Expose()
  source: TimelineSource;

  @ApiProperty()
  @Expose()
  title: string;

  @ApiProperty()
  @Expose()
  summary: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  resourceType: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  resourceId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  correlationId: string | null;

  @ApiPropertyOptional({
    description: 'Structured safe metadata (PII masked)',
    nullable: true,
    type: Object,
  })
  @Expose()
  metadata: Record<string, unknown> | null;

  @ApiProperty({
    type: [String],
    description:
      'Field paths matching the active search query for highlighting',
  })
  @Expose()
  matchedFields: string[];

  @ApiProperty({
    type: [String],
    description: 'IDs of nested child events matching the active search query',
  })
  @Expose()
  matchedChildIds: string[];

  @ApiProperty({
    type: () => [TimelineItemResponseDto],
    description: 'Chronologically ordered nested lifecycle child events',
  })
  @Expose()
  @Type(() => TimelineItemResponseDto)
  children: TimelineItemResponseDto[];
}

export class UserTimelineResponseDto {
  @ApiProperty({ type: UserTimelineSummaryDto })
  @Expose()
  @Type(() => UserTimelineSummaryDto)
  userSummary: UserTimelineSummaryDto;

  @ApiProperty({ type: TimelineSourcesStatusDto })
  @Expose()
  @Type(() => TimelineSourcesStatusDto)
  sourcesStatus: TimelineSourcesStatusDto;

  @ApiProperty({ type: AppliedTimelineFiltersDto })
  @Expose()
  @Type(() => AppliedTimelineFiltersDto)
  appliedFilters: AppliedTimelineFiltersDto;

  @ApiProperty({ type: [TimelineItemResponseDto] })
  @Expose()
  @Type(() => TimelineItemResponseDto)
  data: TimelineItemResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
