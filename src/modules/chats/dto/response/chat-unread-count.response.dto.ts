import { ApiProperty } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

/**
 * Response payload carrying global unread chat counts for badge rendering.
 */
export class ChatUnreadCountResponseDto {
  @ApiProperty({
    description:
      'Total number of unread messages across all non-blocked chat rooms',
    example: 7,
  })
  @Expose()
  unreadCount: number;

  @ApiProperty({
    description:
      'Total number of non-blocked chat rooms with at least one unread message',
    example: 2,
  })
  @Expose()
  unreadRoomsCount: number;
}
