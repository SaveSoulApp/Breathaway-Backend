import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DisputeStatus, PaymentGateway } from '@prisma/client';
import { Expose, Type } from 'class-transformer';

import { PaginationMeta } from '@common/dto';

/**
 * Administrative view of a `PaymentDispute` record.
 */
export class PaymentDisputeResponseDto {
  @ApiProperty({ description: 'Internal ULID of the dispute record.' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'Linked PaymentOrder ULID.' })
  @Expose()
  paymentOrderId: string;

  @ApiPropertyOptional({
    description: 'Owning user ULID (null if account was deleted).',
    nullable: true,
  })
  @Expose()
  userId: string | null;

  @ApiPropertyOptional({
    description: 'Linked CHARGEBACK Transaction ULID.',
    nullable: true,
  })
  @Expose()
  chargebackTransactionId: string | null;

  @ApiProperty({ enum: PaymentGateway, enumName: 'PaymentGateway' })
  @Expose()
  gateway: PaymentGateway;

  @ApiProperty({ description: 'Gateway dispute identifier.' })
  @Expose()
  gatewayDisputeId: string;

  @ApiProperty({
    description:
      'Dispute status (WON = BreathAway won, LOST = BreathAway lost).',
    enum: DisputeStatus,
    enumName: 'DisputeStatus',
  })
  @Expose()
  status: DisputeStatus;

  @ApiProperty({ description: 'Disputed amount in smallest currency unit.' })
  @Expose()
  amount: number;

  @ApiProperty({ description: 'Three-letter ISO-4217 currency code.' })
  @Expose()
  currency: string;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  reason: string | null;

  @ApiProperty()
  @Expose()
  creditsRequested: number;

  @ApiProperty()
  @Expose()
  creditsRevoked: number;

  @ApiProperty()
  @Expose()
  likesVoidedCount: number;

  @ApiProperty({ type: [String] })
  @Expose()
  voidedLikeIds: string[];

  @ApiProperty({ type: [String] })
  @Expose()
  voidedMatchIds: string[];

  @ApiProperty()
  @Expose()
  accountHeld: boolean;

  @ApiProperty()
  @Expose()
  openedAt: Date;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  closedAt: Date | null;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiProperty()
  @Expose()
  updatedAt: Date;
}

/**
 * Paginated response for `GET /admin/payments/disputes`.
 */
export class PaginatedPaymentDisputesResponseDto {
  @ApiProperty({ type: [PaymentDisputeResponseDto] })
  @Expose()
  @Type(() => PaymentDisputeResponseDto)
  data: PaymentDisputeResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
