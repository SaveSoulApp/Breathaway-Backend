import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

export class ChatRoomOtherUserDto {
  @ApiProperty({ description: 'The unique user ID of the other participant' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'First name of the participant' })
  @Expose()
  firstName: string;

  @ApiPropertyOptional({
    description: 'Last name of the participant',
    nullable: true,
  })
  @Expose()
  lastName: string | null;
}

export class ChatRoomLastMessageDto {
  @ApiProperty({ description: 'The unique message UUID' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'The user ID of the message sender' })
  @Expose()
  senderId: string;

  @ApiProperty({ description: 'Decrypted text content of the latest message' })
  @Expose()
  content: string;

  @ApiProperty({ description: 'Timestamp when the latest message was sent' })
  @Expose()
  createdAt: Date;

  @ApiPropertyOptional({
    description: 'Timestamp when the message was read, or null if unread',
    nullable: true,
  })
  @Expose()
  readAt: Date | null;
}

export class ChatRoomResponseDto {
  @ApiProperty({ description: 'The unique ID of the chat room' })
  @Expose()
  id: string;

  @ApiProperty({ description: 'ID of the first user in the room' })
  @Expose()
  userOneId: string;

  @ApiProperty({ description: 'ID of the second user in the room' })
  @Expose()
  userTwoId: string;

  @ApiPropertyOptional({
    description:
      'Basic profile information of the other participant in the chat. May be null if the profile could not be loaded.',
    type: () => ChatRoomOtherUserDto,
    nullable: true,
  })
  @Expose()
  @Type(() => ChatRoomOtherUserDto)
  otherUser: ChatRoomOtherUserDto | null;

  @ApiProperty({
    description: 'Number of unread messages in this room for the current user',
    example: 2,
  })
  @Expose()
  unreadCount: number;

  @ApiPropertyOptional({
    description: 'Latest message preview for this room, or null if no messages',
    type: () => ChatRoomLastMessageDto,
    nullable: true,
  })
  @Expose()
  @Type(() => ChatRoomLastMessageDto)
  lastMessage: ChatRoomLastMessageDto | null;

  @ApiPropertyOptional({
    description: 'Timestamp when the chat room was created',
  })
  @Expose()
  createdAt?: Date;

  @ApiPropertyOptional({
    description: 'Timestamp of the most recent room activity',
  })
  @Expose()
  updatedAt?: Date;
}
