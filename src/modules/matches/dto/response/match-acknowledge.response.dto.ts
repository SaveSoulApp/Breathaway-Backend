import { ApiProperty } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class MatchAcknowledgeResponseDto {
  @ApiProperty({ description: 'The ID of the acknowledged match' })
  @Expose()
  id: string;

  @ApiProperty({
    description: 'Whether the calling user has acknowledged this match',
    example: true,
  })
  @Expose()
  isAcknowledged: boolean;

  @ApiProperty({
    description: 'Timestamp when the calling user acknowledged this match',
  })
  @Expose()
  acknowledgedAt: Date;
}
