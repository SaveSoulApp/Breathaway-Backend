import { ApiPropertyOptional } from '@nestjs/swagger';
import { DisputeStatus, DisputeType, PaymentGateway } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

import { ULID_PATTERN } from '@common/pipes/ulid-validation.pipe';

/**
 * Query parameters for filtering administrative payment dispute listings.
 */
export class ListPaymentDisputesQueryDto {
  @ApiPropertyOptional({ description: 'Page number (1-indexed).', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({
    description: 'Items per page (1-100).',
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'Filter by dispute status (WON = BreathAway won, LOST = BreathAway lost).',
    enum: DisputeStatus,
    enumName: 'DisputeStatus',
  })
  @IsOptional()
  @IsEnum(DisputeStatus)
  status?: DisputeStatus;

  @ApiPropertyOptional({
    description: 'Filter by payment gateway.',
    enum: PaymentGateway,
    enumName: 'PaymentGateway',
  })
  @IsOptional()
  @IsEnum(PaymentGateway)
  gateway?: PaymentGateway;

  @ApiPropertyOptional({ description: 'Filter by user ULID.' })
  @IsOptional()
  @IsString()
  @Matches(ULID_PATTERN, { message: 'userId must be a valid ULID' })
  userId?: string;

  @ApiPropertyOptional({ description: 'Filter by PaymentOrder ULID.' })
  @IsOptional()
  @IsString()
  @Matches(ULID_PATTERN, { message: 'paymentOrderId must be a valid ULID' })
  paymentOrderId?: string;

  @ApiPropertyOptional({
    description: 'Filter by dispute type (INQUIRY, CHARGEBACK, etc.).',
    enum: DisputeType,
    enumName: 'DisputeType',
  })
  @IsOptional()
  @IsEnum(DisputeType)
  disputeType?: DisputeType;

  @ApiPropertyOptional({
    description:
      'Filter disputes with evidence response deadline on or before this ISO timestamp.',
  })
  @IsOptional()
  @IsDateString()
  dueBefore?: string;

  @ApiPropertyOptional({
    description:
      'Sort disputes by openedAt (default) or respondBy SLA deadline.',
    enum: ['openedAt', 'respondBy'],
  })
  @IsOptional()
  @IsIn(['openedAt', 'respondBy'])
  sortBy?: 'openedAt' | 'respondBy';
}
