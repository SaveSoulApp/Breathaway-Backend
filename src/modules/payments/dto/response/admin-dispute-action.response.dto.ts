import { ApiProperty } from '@nestjs/swagger';
import { DisputeStatus } from '@prisma/client';
import { Expose } from 'class-transformer';

/**
 * Response payload after an administrator manually resolves an open payment dispute.
 */
export class ResolvePaymentDisputeResponseDto {
  @ApiProperty({ description: 'Internal ULID of the resolved PaymentDispute.' })
  @Expose()
  disputeId: string;

  @ApiProperty({
    description: 'Resulting terminal dispute status.',
    enum: [DisputeStatus.WON, DisputeStatus.LOST],
  })
  @Expose()
  status: typeof DisputeStatus.WON | typeof DisputeStatus.LOST;
}

/**
 * Response payload after an administrator processes a dispute account-hold lift.
 */
export class LiftDisputeHoldResponseDto {
  @ApiProperty({ description: 'Internal ULID of the PaymentDispute.' })
  @Expose()
  disputeId: string;

  @ApiProperty({
    description:
      'Whether a dispute-induced SUSPENDED user account was restored to ACTIVE.',
  })
  @Expose()
  accountRestored: boolean;
}
