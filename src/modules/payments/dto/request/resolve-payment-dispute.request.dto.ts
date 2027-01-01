import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DisputeStatus } from '@prisma/client';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Payload for manually resolving an `OPEN` payment dispute from the admin panel.
 */
export class ResolvePaymentDisputeRequestDto {
  @ApiProperty({
    description:
      'Terminal dispute outcome (`WON` = BreathAway won, `LOST` = BreathAway lost).',
    enum: [DisputeStatus.WON, DisputeStatus.LOST],
  })
  @IsIn([DisputeStatus.WON, DisputeStatus.LOST])
  outcome: typeof DisputeStatus.WON | typeof DisputeStatus.LOST;

  @ApiProperty({
    description: 'Audit justification explaining the manual resolution.',
    example: 'Confirmed won via Stripe dashboard after missed webhook retry.',
  })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;

  @ApiPropertyOptional({
    description: 'Optional gateway case reference or support note.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  gatewayNote?: string;

  @ApiPropertyOptional({
    description:
      'When outcome is WON, whether to automatically lift the dispute hold (defaults to true).',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  restoreAccountHold?: boolean;
}
