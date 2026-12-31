import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Query parameters for the public one-click email unsubscribe endpoint.
 */
export class UnsubscribeQueryRequestDto {
  /** Signed HMAC-SHA256 unsubscribe token embedded in email links and List-Unsubscribe headers. */
  @ApiProperty({
    description: 'Signed HMAC-SHA256 unsubscribe token from email link',
    example: 'eyJ2IjoxLCJzdWIiOiIwMUp...signature',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  token: string;
}
