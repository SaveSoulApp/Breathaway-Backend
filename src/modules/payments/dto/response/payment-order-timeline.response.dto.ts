import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  PaymentEventActorType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  PaymentRefundType,
} from '@prisma/client';
import { Expose, Type } from 'class-transformer';

import { PaymentDisputeResponseDto } from './payment-dispute.response.dto';

export class PaymentOrderSummaryDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiPropertyOptional({
    description: 'Owning user ULID (null if account was deleted).',
    nullable: true,
  })
  @Expose()
  userId: string | null;

  @ApiProperty()
  @Expose()
  planId: string;

  @ApiProperty({ enum: PaymentGateway, enumName: 'PaymentGateway' })
  @Expose()
  gateway: PaymentGateway;

  @ApiProperty()
  @Expose()
  gatewayOrderId: string;

  @ApiProperty({ enum: PaymentOrderStatus, enumName: 'PaymentOrderStatus' })
  @Expose()
  status: PaymentOrderStatus;

  @ApiProperty()
  @Expose()
  amount: number;

  @ApiProperty()
  @Expose()
  currency: string;

  @ApiProperty()
  @Expose()
  countryCode: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  transactionId: string | null;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiProperty()
  @Expose()
  updatedAt: Date;
}

export class PaymentRefundSummaryDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty()
  @Expose()
  refundTransactionId: string;

  @ApiProperty({ enum: PaymentGateway, enumName: 'PaymentGateway' })
  @Expose()
  gateway: PaymentGateway;

  @ApiProperty()
  @Expose()
  gatewayRefundId: string;

  @ApiProperty({ enum: PaymentRefundType, enumName: 'PaymentRefundType' })
  @Expose()
  refundType: PaymentRefundType;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  gatewayStatus: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  acquirerRef: string | null;

  @ApiProperty()
  @Expose()
  amount: number;

  @ApiProperty()
  @Expose()
  currency: string;

  @ApiProperty()
  @Expose()
  creditsRevoked: number;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  reason: string | null;

  @ApiProperty()
  @Expose()
  occurredAt: Date;

  @ApiProperty()
  @Expose()
  createdAt: Date;
}

export class PaymentOrderEventItemDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty({
    enum: PaymentOrderEventType,
    enumName: 'PaymentOrderEventType',
  })
  @Expose()
  eventType: PaymentOrderEventType;

  @ApiProperty({
    enum: PaymentEventActorType,
    enumName: 'PaymentEventActorType',
  })
  @Expose()
  actorType: PaymentEventActorType;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  actorId: string | null;

  @ApiPropertyOptional({
    enum: PaymentOrderStatus,
    enumName: 'PaymentOrderStatus',
    nullable: true,
  })
  @Expose()
  previousStatus: PaymentOrderStatus | null;

  @ApiPropertyOptional({
    enum: PaymentOrderStatus,
    enumName: 'PaymentOrderStatus',
    nullable: true,
  })
  @Expose()
  newStatus: PaymentOrderStatus | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  transactionId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  refundId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  disputeId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  gatewayEventId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  amount: number | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  creditsDelta: number | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  metadata: unknown;

  @ApiProperty()
  @Expose()
  occurredAt: Date;

  @ApiProperty()
  @Expose()
  createdAt: Date;
}

/**
 * Full lossless timeline for a `PaymentOrder` including linked refunds,
 * disputes, and chronological `PaymentOrderEvent` records.
 */
export class PaymentOrderTimelineResponseDto {
  @ApiProperty({ type: PaymentOrderSummaryDto })
  @Expose()
  @Type(() => PaymentOrderSummaryDto)
  order: PaymentOrderSummaryDto;

  @ApiProperty({ type: [PaymentRefundSummaryDto] })
  @Expose()
  @Type(() => PaymentRefundSummaryDto)
  refunds: PaymentRefundSummaryDto[];

  @ApiProperty({ type: [PaymentDisputeResponseDto] })
  @Expose()
  @Type(() => PaymentDisputeResponseDto)
  disputes: PaymentDisputeResponseDto[];

  @ApiProperty({ type: [PaymentOrderEventItemDto] })
  @Expose()
  @Type(() => PaymentOrderEventItemDto)
  events: PaymentOrderEventItemDto[];
}
