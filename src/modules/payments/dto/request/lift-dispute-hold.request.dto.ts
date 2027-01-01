import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Payload for lifting a dispute-related `SUSPENDED` account hold from the admin panel.
 */
export class LiftDisputeHoldRequestDto {
  @ApiProperty({
    description: 'Mandatory audit justification for lifting the dispute hold.',
    example: 'Verified bank error with customer; evidence submitted.',
  })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;
}
