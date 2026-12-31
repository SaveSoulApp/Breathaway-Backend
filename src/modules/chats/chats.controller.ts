import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, CurrentUserId } from '@common/decorators';
import { JwtAuthGuard } from '@common/guards';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import { ChatsService } from './chats.service';
import { CurrentChatRoom } from './decorators';
import {
  ChatMessagesResponseDto,
  ChatRoomKeyResponseDto,
  ChatRoomsResponseDto,
  ChatUnreadCountResponseDto,
  CreateMessageRequestDto,
  DeleteMessagesRequestDto,
  DeleteMessagesResponseDto,
  GetMessagesRequestDto,
  GetRoomsRequestDto,
  MarkMessageReadRequestDto,
  MarkMessagesReadResponseDto,
  MessageResponseDto,
  SupabaseTokenResponseDto,
} from './dto';
import { ChatRoomParticipantGuard } from './guards';
import type { ChatRoomRecord } from './interfaces';
import { SupabaseAuthService } from './services/supabase-auth.service';

/**
 * Exposes authenticated v1 endpoints for Supabase Realtime JWT minting, E2EE message
 * delivery, room listing, message history pagination, room DEK retrieval, read receipts,
 * and message deletion.
 */
@ApiTags('Chats')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'chats',
  version: ['1'],
})
export class ChatsController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly chatsService: ChatsService,
    private readonly supabaseAuthService: SupabaseAuthService,
  ) {
    super(logger);
  }

  /**
   * Mints a short-lived ES256 JWT so the mobile/web client can subscribe to
   * Supabase Realtime channels under Row-Level Security (`auth.uid()`).
   *
   * @param userId - ULID of the authenticated user.
   * @returns Object containing the signed Supabase `token`.
   */
  @Get('supabase-token')
  @ApiOperation({ summary: 'Get Supabase Realtime JWT' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'JWT retrieved successfully',
    type: SupabaseTokenResponseDto,
  })
  @SerializeExpose(SupabaseTokenResponseDto)
  getSupabaseToken(@CurrentUserId() userId: string) {
    const token = this.supabaseAuthService.generateToken(userId);
    return { token };
  }

  /**
   * Encrypts and sends a new chat message to a target user, idempotently
   * creating the E2EE chat room on first message if needed.
   *
   * @param userId - ULID of the authenticated sender.
   * @param dto - Recipient reference, plaintext message content, and optional type/reply metadata.
   * @returns The persisted message DTO with decrypted display fields for the sender.
   */
  @Post('messages')
  @ApiOperation({ summary: 'Send a new chat message' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Message sent successfully',
    type: MessageResponseDto,
  })
  @SerializeExpose(MessageResponseDto)
  async sendMessage(
    @CurrentUserId() userId: string,
    @Body() dto: CreateMessageRequestDto,
  ) {
    return this.chatsService.sendMessage(userId, dto);
  }

  /**
   * Advances read receipts inside an authorized chat room up to the specified message/timestamp.
   *
   * @param userId - ULID of the authenticated participant marking messages read.
   * @param room - Authorized `ChatRoomRecord` attached by `ChatRoomParticipantGuard`.
   * @param dto - Read receipt watermark payload.
   * @returns `{ success: true }` once the Supabase room/message watermark is updated.
   */
  @Post(':roomId/messages/read')
  @UseGuards(ChatRoomParticipantGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark messages as read' })
  @ApiParam({ name: 'roomId', description: 'The unique room UUID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Messages marked as read',
    type: MarkMessagesReadResponseDto,
  })
  @SerializeExpose(MarkMessagesReadResponseDto)
  async markMessagesRead(
    @CurrentUserId() userId: string,
    @CurrentChatRoom() room: ChatRoomRecord,
    @Body() dto: MarkMessageReadRequestDto,
  ) {
    await this.chatsService.markMessageRead(userId, room, dto);
    return { success: true };
  }

  /**
   * Lists active chat rooms for the authenticated user ordered by recent activity,
   * enriched with participant profiles, unread counts, and decrypted last-message previews.
   *
   * @param userId - ULID of the authenticated user.
   * @param query - Pagination and filter query options.
   * @returns Ordered list of chat rooms with unread counts and last-message previews.
   */
  @Get('rooms')
  @ApiOperation({ summary: 'Get active chat rooms for the current user' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Chat rooms retrieved successfully',
    type: ChatRoomsResponseDto,
  })
  @SerializeExpose(ChatRoomsResponseDto)
  async getRooms(
    @CurrentUserId() userId: string,
    @Query() query: GetRoomsRequestDto,
  ): Promise<ChatRoomsResponseDto> {
    return this.chatsService.getRooms(userId, query);
  }

  /**
   * Returns the global unread chat message count and unread room count for badge rendering.
   *
   * @param userId - ULID of the authenticated user.
   * @returns Unread message count and number of rooms with unread messages.
   */
  @Get('unread-count')
  @ApiOperation({
    summary: 'Get global unread chat count',
    description:
      'Returns the total number of unread messages and unread chat rooms across all non-blocked chats for badge rendering.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Unread chat count retrieved successfully',
    type: ChatUnreadCountResponseDto,
  })
  @SerializeExpose(ChatUnreadCountResponseDto)
  async getUnreadCount(
    @CurrentUserId() userId: string,
  ): Promise<ChatUnreadCountResponseDto> {
    return this.chatsService.getUnreadCount(userId);
  }

  /**
   * Retrieves cursor-paginated messages for an authorized chat room.
   *
   * @param userId - ULID of the authenticated room participant.
   * @param room - Authorized `ChatRoomRecord` attached by `ChatRoomParticipantGuard`.
   * @param query - Cursor pagination options.
   * @returns Paginated message list alongside cursors for loading older history.
   */
  @Get(':roomId/messages')
  @UseGuards(ChatRoomParticipantGuard)
  @ApiOperation({ summary: 'Get chat messages with cursor pagination' })
  @ApiParam({ name: 'roomId', description: 'The unique room UUID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Messages retrieved successfully',
    type: ChatMessagesResponseDto,
  })
  @SerializeExpose(ChatMessagesResponseDto)
  async getMessages(
    @CurrentUserId() userId: string,
    @CurrentChatRoom() room: ChatRoomRecord,
    @Query() query: GetMessagesRequestDto,
  ) {
    return this.chatsService.getMessages(userId, room, query);
  }

  /**
   * Unwraps and returns the 32-byte AES-256 room Data Encryption Key (DEK) so an
   * authorized participant can decrypt Supabase Realtime payloads client-side.
   *
   * @param userId - ULID of the authenticated room participant.
   * @param room - Authorized `ChatRoomRecord` attached by `ChatRoomParticipantGuard`.
   * @returns Unwrapped room key material and key version identifier.
   */
  @Get(':roomId/key')
  @UseGuards(ChatRoomParticipantGuard)
  @ApiOperation({
    summary: 'Get unwrapped room encryption key for message decryption',
    description:
      'Returns the raw 32-byte AES-256 room data key (DEK) for authorized participants to decrypt messages in-browser or on mobile clients.',
  })
  @ApiParam({ name: 'roomId', description: 'The unique room UUID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Room encryption key retrieved successfully',
    type: ChatRoomKeyResponseDto,
  })
  @SerializeExpose(ChatRoomKeyResponseDto)
  async getRoomKey(
    @CurrentUserId() userId: string,
    @CurrentChatRoom() room: ChatRoomRecord,
  ) {
    return this.chatsService.getRoomKey(userId, room);
  }

  /**
   * Soft- or hard-deletes one or more messages owned by the calling participant
   * within an authorized chat room.
   *
   * @param userId - ULID of the authenticated sender requesting deletion.
   * @param room - Authorized `ChatRoomRecord` attached by `ChatRoomParticipantGuard`.
   * @param dto - Target message IDs to delete.
   * @returns Deletion result summary for the requested message IDs.
   */
  @Delete(':roomId/messages')
  @UseGuards(ChatRoomParticipantGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete chat messages (batch or single)',
    description:
      'Deletes one or more messages sent by the calling participant from the specified chat room.',
  })
  @ApiParam({ name: 'roomId', description: 'The unique room UUID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Messages deleted successfully',
    type: DeleteMessagesResponseDto,
  })
  @SerializeExpose(DeleteMessagesResponseDto)
  async deleteMessages(
    @CurrentUserId() userId: string,
    @CurrentChatRoom() room: ChatRoomRecord,
    @Body() dto: DeleteMessagesRequestDto,
  ) {
    return this.chatsService.deleteMessages(userId, room, dto);
  }

  /**
   * Convenience endpoint that delegates single-message deletion to `deleteMessages`.
   *
   * @param userId - ULID of the authenticated sender requesting deletion.
   * @param room - Authorized `ChatRoomRecord` attached by `ChatRoomParticipantGuard`.
   * @param messageId - UUID of the single message to delete.
   * @returns Deletion result summary for the deleted message.
   */
  @Delete(':roomId/messages/:messageId')
  @UseGuards(ChatRoomParticipantGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete a single chat message',
    description:
      'Convenience endpoint to delete a single message sent by the calling participant.',
  })
  @ApiParam({ name: 'roomId', description: 'The unique room UUID' })
  @ApiParam({ name: 'messageId', description: 'The unique message UUID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Message deleted successfully',
    type: DeleteMessagesResponseDto,
  })
  @SerializeExpose(DeleteMessagesResponseDto)
  async deleteSingleMessage(
    @CurrentUserId() userId: string,
    @CurrentChatRoom() room: ChatRoomRecord,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ) {
    return this.chatsService.deleteMessages(userId, room, {
      messageIds: [messageId],
    });
  }
}
