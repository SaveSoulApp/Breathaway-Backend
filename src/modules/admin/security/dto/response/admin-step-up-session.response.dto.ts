import { ApiProperty } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class AdminStepUpSessionResponseDto {
  @ApiProperty({
    description: 'Opaque short-lived step-up session token for Tier 2 routes',
  })
  @Expose()
  stepUpToken: string;

  @ApiProperty({
    description: 'Timestamp when the step-up session expires',
  })
  @Expose()
  expiresAt: Date;

  @ApiProperty({
    description: 'Session lifetime in seconds',
  })
  @Expose()
  ttlSeconds: number;
}
