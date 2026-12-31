import { ApiProperty } from '@nestjs/swagger';
import { ConsentChannel } from '@prisma/client';
import { Expose } from 'class-transformer';

/**
 * Response payload returned after processing a one-click email unsubscribe request.
 */
export class UnsubscribeResponseDto {
  /** Indicates the opt-out action succeeded (always true on 200 OK, including idempotent retries). */
  @ApiProperty({
    example: true,
    description: 'Unsubscribe operation succeeded',
  })
  @Expose()
  unsubscribed: boolean;

  /** Communication channel opted out via this link. */
  @ApiProperty({
    enum: ConsentChannel,
    example: ConsentChannel.EMAIL,
    description: 'Channel unsubscribed',
  })
  @Expose()
  channel: ConsentChannel;

  /** Resulting state of the user email notification preference. */
  @ApiProperty({
    example: false,
    description: 'Current email notification preference state',
  })
  @Expose()
  emailEnabled: boolean;

  /** True when email notifications were already disabled prior to this request. */
  @ApiProperty({
    example: false,
    description: 'Whether email notifications were already disabled',
  })
  @Expose()
  alreadyUnsubscribed: boolean;

  /** Human-readable confirmation message. */
  @ApiProperty({
    example: 'You have been unsubscribed from BreathAway emails.',
    description: 'Confirmation status message',
  })
  @Expose()
  message: string;
}
