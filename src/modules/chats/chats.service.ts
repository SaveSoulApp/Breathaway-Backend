import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { MatchStatus } from '@prisma/client';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { BlocksService } from '@modules/blocks/blocks.service';
import { USER_DELETED_EVENT, UserDeletedEvent } from '@modules/profiles/events';

import {
  ActiveMatchRequiredException,
  ChatRoomAccessForbiddenException,
  ChatRoomNotFoundException,
  MessageDeletionForbiddenException,
  MessageNotFoundException,
  SelfMessageException,
  UserBlockedException,
} from './application/exceptions';
import {
  ChatRoomKeyResponseDto,
  CreateMessageRequestDto,
  DeleteMessagesRequestDto,
  DeleteMessagesResponseDto,
  GetMessagesRequestDto,
  GetRoomsRequestDto,
  MarkMessageReadRequestDto,
} from './dto';
import { CHAT_MESSAGE_SENT_EVENT, ChatMessageSentEvent } from './events';
import { ChatRoomRecord } from './interfaces';
import { ChatCryptoService } from './services/chat-crypto.service';
import {
  generateRoomParticipants,
  getOtherParticipantId,
  sanitizeLimit,
} from './utils/chats.utils';

/**
 * Manages hybrid Supabase + PostgreSQL E2EE direct messaging: room provisioning with
 * KMS/envelope-wrapped AES-256-GCM DEKs, active-match and block enforcement, encrypted
 * message persistence, read receipts, and unread count projections.
 */
@Injectable()
export class ChatsService extends BaseService {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly supabase: SupabaseClient<any, 'public', any>;

  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly blocksService: BlocksService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly chatCryptoService: ChatCryptoService,
  ) {
    super(logger);
    const supabaseUrl = this.configService.get<string>('SUPABASE_URL')?.trim();
    const supabaseKey = this.configService
      .get<string>('SUPABASE_SERVICE_ROLE_KEY')
      ?.trim();

    if (!supabaseUrl || !supabaseKey) {
      const missingKeys: string[] = [];
      if (!supabaseUrl) missingKeys.push('SUPABASE_URL');
      if (!supabaseKey) missingKeys.push('SUPABASE_SERVICE_ROLE_KEY');

      this.logger.error(
        `Failed to initialize ChatsService: missing required configuration [${missingKeys.join(', ')}]`,
        { step: 'init', missingKeys },
      );

      throw new InternalServerErrorException(
        `Chat configuration is missing: ${missingKeys.join(', ')}`,
      );
    }

    // Initialize with service role key to bypass RLS for server-side operations
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    this.supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });
  }

  /**
   * Asserts that a room exists and that the calling user is an authorized participant.
   * Prevents IDOR (Insecure Direct Object Reference) access to arbitrary chat rooms.
   *
   * @param userId - ID of the calling user.
   * @param roomId - ID of the chat room.
   * @returns The room record if valid.
   * @throws {ChatRoomNotFoundException} If the room does not exist.
   * @throws {ChatRoomAccessForbiddenException} If the user is not a participant in the room.
   */
  async assertRoomParticipant(
    userId: string,
    roomId: string,
  ): Promise<ChatRoomRecord> {
    let data;
    let error;
    try {
      const response = await this.supabase
        .from('ChatRoom')
        .select('id, userOneId, userTwoId, wrappedRoomKey, roomKeyId')
        .eq('id', roomId)
        .single();
      data = response.data;
      error = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to verify chat room participant', {
        roomId,
        userId,
        step: 'assert_participant',
        err: serializeError(err),
      });
      throw new InternalServerErrorException(
        'Failed to verify chat room access',
      );
    }

    if (error || !data) {
      this.logger.warn('Chat room not found', {
        roomId,
        userId,
        step: 'assert_participant',
      });
      throw new ChatRoomNotFoundException(roomId);
    }

    const room = data as ChatRoomRecord;

    if (room.userOneId !== userId && room.userTwoId !== userId) {
      this.logger.warn('Unauthorized chat room access attempt', {
        roomId,
        userId,
        userOneId: room.userOneId,
        userTwoId: room.userTwoId,
        step: 'assert_participant',
      });
      throw new ChatRoomAccessForbiddenException(roomId);
    }

    return room;
  }

  /**
   * Resolves the ChatRoomRecord, either directly or by validating participant access.
   */
  private async resolveRoom(
    userId: string,
    roomOrId: ChatRoomRecord | string,
  ): Promise<ChatRoomRecord> {
    return typeof roomOrId === 'string'
      ? this.assertRoomParticipant(userId, roomOrId)
      : roomOrId;
  }

  /**
   * Unwraps the room's AES-256 data key via ChatCryptoService.
   * Enforces that the room record possesses valid encryption metadata, throwing
   * an InternalServerErrorException if the key is missing or corrupted.
   */
  private getOrUnwrapRoomKey(room: {
    id: string;
    wrappedRoomKey?: string | null;
    roomKeyId?: string | null;
  }): Buffer {
    if (!room.wrappedRoomKey || !room.roomKeyId) {
      this.logger.error('Chat room is missing encryption key metadata', {
        roomId: room.id,
        step: 'unwrap_room_key',
      });
      throw new InternalServerErrorException(
        'Chat room encryption key is missing or corrupted',
      );
    }

    return this.chatCryptoService.unwrapRoomKey(
      room.wrappedRoomKey,
      room.roomKeyId,
    );
  }

  /**
   * Ensures no active bidirectional block exists between `userId` and the other participant in `room`.
   */
  private async assertNotBlocked(
    userId: string,
    room: ChatRoomRecord,
    step: string,
  ): Promise<void> {
    const otherUserId = getOtherParticipantId(room, userId);
    const isBlocked = await this.blocksService.isBlocked(userId, otherUserId);
    if (isBlocked) {
      this.logger.warn(
        'Chat operation forbidden: active block exists between users',
        {
          userId,
          targetUserId: otherUserId,
          roomId: room.id,
          step,
        },
      );
      throw new UserBlockedException();
    }
  }

  /**
   * Retrieves the raw 32-byte AES-256 room encryption key for the authorized participant.
   * Allows web and mobile clients to decrypt messages in-browser or on device.
   *
   * @param userId - ID of calling user.
   * @param roomOrId - Chat room record (pre-validated by guard) or room ID string.
   * @returns The room ID, base64 key, and algorithm.
   */
  async getRoomKey(
    userId: string,
    roomOrId: ChatRoomRecord | string,
  ): Promise<ChatRoomKeyResponseDto> {
    const room = await this.resolveRoom(userId, roomOrId);
    const roomId = room.id;
    await this.assertNotBlocked(userId, room, 'get_room_key');

    const roomKey = this.getOrUnwrapRoomKey(room);

    this.logger.event(LOG_EVENT.CHAT_ROOM_KEY_ACCESSED, {
      userId,
      roomId,
      algorithm: 'AES-GCM-256',
    });

    return {
      roomId,
      key: roomKey.toString('base64'),
      algorithm: 'AES-GCM-256',
    };
  }

  /**
   * Retrieves all chat rooms for the specified user, filtered by blocklists and enriched with counterpart profiles.
   */
  async getRooms(userId: string, dto: GetRoomsRequestDto) {
    const limit = sanitizeLimit(dto.limit);
    const rawRooms = await this.fetchUserRooms(userId, limit);
    const unblockedRooms = await this.filterBlockedRooms(userId, rawRooms);
    const enrichedRooms = await this.enrichRoomsWithProfiles(
      userId,
      unblockedRooms,
    );

    return { rooms: enrichedRooms };
  }

  /**
   * Fetches raw chat rooms from Supabase where the user is a participant.
   */
  private async fetchUserRooms(
    userId: string,
    limit: number,
  ): Promise<ChatRoomRecord[]> {
    let data;
    let error;
    try {
      const response = await this.supabase
        .from('ChatRoom')
        .select('*')
        .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`)
        .limit(limit);

      data = response.data;
      error = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to fetch chat rooms', {
        userId,
        limit,
        step: 'fetch_rooms',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to fetch chat rooms');
    }

    if (error) {
      this.logger.error('Failed to fetch chat rooms', {
        userId,
        limit,
        step: 'fetch_rooms',
        err: serializeError(error),
      });
      throw new InternalServerErrorException('Failed to fetch chat rooms');
    }

    return (data as ChatRoomRecord[]) || [];
  }

  /**
   * Filters out chat rooms involving users with whom an active block exists.
   */
  private async filterBlockedRooms(
    userId: string,
    rooms: ChatRoomRecord[],
  ): Promise<ChatRoomRecord[]> {
    if (rooms.length === 0) {
      return [];
    }

    let blockedUserIds = new Set<string>();
    try {
      const activeBlocks = await this.prisma.block.findMany({
        where: {
          OR: [{ blockerUserId: userId }, { blockedUserId: userId }],
          deletedAt: null,
        },
        select: { blockerUserId: true, blockedUserId: true },
      });

      blockedUserIds = new Set(
        activeBlocks
          .map((b) =>
            b.blockerUserId === userId ? b.blockedUserId : b.blockerUserId,
          )
          .filter((id): id is string => Boolean(id)),
      );
    } catch (err: unknown) {
      this.logger.error('Failed to fetch active blocks for user rooms', {
        userId,
        step: 'fetch_blocks',
        err: serializeError(err),
      });
      throw new InternalServerErrorException(
        'Failed to filter blocked chat rooms',
      );
    }

    return rooms.filter(
      (room) => !blockedUserIds.has(getOtherParticipantId(room, userId)),
    );
  }

  /**
   * Enriches chat rooms with decrypted counterpart user profiles.
   */
  private async enrichRoomsWithProfiles(
    userId: string,
    rooms: ChatRoomRecord[],
  ) {
    if (rooms.length === 0) {
      return [];
    }

    const otherUserIds = Array.from(
      new Set(rooms.map((room) => getOtherParticipantId(room, userId))),
    );

    let profiles: Array<{
      userId: string;
      firstName: string;
      lastName: string | null;
    }> = [];

    if (otherUserIds.length > 0) {
      try {
        const rawProfiles = await this.prisma.userProfile.findMany({
          where: { userId: { in: otherUserIds } },
          select: { userId: true, firstName: true, lastName: true },
        });

        profiles = await Promise.all(
          rawProfiles.map(async (p) => {
            const [decryptedFirst, decryptedLast] = await Promise.all([
              this.identityCryptoService.decryptText(
                p.firstName,
                CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
              ),
              p.lastName
                ? this.identityCryptoService.decryptText(
                    p.lastName,
                    CRYPTO_AAD.USER_PROFILE_LAST_NAME,
                  )
                : Promise.resolve(null),
            ]);
            return {
              userId: p.userId,
              firstName: decryptedFirst ?? '',
              lastName: decryptedLast ?? null,
            };
          }),
        );
      } catch (err: unknown) {
        this.logger.error('Failed to fetch user profiles for chat rooms', {
          userId,
          otherUserIds,
          step: 'fetch_profiles',
          err: serializeError(err),
        });
      }
    }

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    return rooms.map((room) => {
      const otherUserId = getOtherParticipantId(room, userId);
      const profile = profileMap.get(otherUserId);
      return {
        ...room,
        otherUser: profile
          ? {
              id: profile.userId,
              firstName: profile.firstName,
              lastName: profile.lastName,
            }
          : null,
      };
    });
  }

  /**
   * Fetches paginated, decrypted messages for the specified chat room.
   */
  async getMessages(
    userId: string,
    roomOrId: ChatRoomRecord | string,
    dto: GetMessagesRequestDto,
  ) {
    const room = await this.resolveRoom(userId, roomOrId);
    const roomId = room.id;
    await this.assertNotBlocked(userId, room, 'get_messages');
    const roomKey = this.getOrUnwrapRoomKey(room);

    const { cursor } = dto;
    const limit = sanitizeLimit(dto.limit);

    let query = this.supabase
      .from('Message')
      .select('*')
      .eq('roomId', roomId)
      .order('createdAt', { ascending: false })
      .limit(limit);

    if (cursor) {
      query = query.lt('createdAt', cursor);
    }

    let data;
    let error;
    try {
      const response = await query;
      data = response.data;
      error = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to fetch messages', {
        roomId,
        cursor,
        limit,
        step: 'fetch_messages',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to fetch messages');
    }

    if (error) {
      this.logger.error('Failed to fetch messages', {
        roomId,
        cursor,
        limit,
        step: 'fetch_messages',
        err: serializeError(error),
      });
      throw new InternalServerErrorException('Failed to fetch messages');
    }

    type MessageRecord = {
      id: string;
      roomId: string;
      senderId: string;
      content: string;
      createdAt: string;
      readAt?: string | null;
      [key: string]: unknown;
    };

    const rawMessages = (data as MessageRecord[]) || [];
    const messages = rawMessages.map((msg) => ({
      ...msg,
      content: this.chatCryptoService.decryptMessage(msg.content, roomKey),
    }));

    return {
      messages,
      nextCursor:
        messages.length === limit
          ? messages[messages.length - 1].createdAt
          : null,
    };
  }

  /**
   * Validates business invariants prior to sending a message:
   * - Self-messaging is prohibited
   * - Mutual block checks
   * - Presence of an active match
   */
  private async validateMessageInvariants(
    senderId: string,
    targetUserId: string,
  ): Promise<{ id: string }> {
    if (senderId === targetUserId) {
      this.logger.warn('Message send failed: cannot message self', {
        senderId,
        targetUserId,
        step: 'validate_message',
      });
      throw new SelfMessageException();
    }

    const [isBlocked, activeMatch] = await Promise.all([
      this.blocksService.isBlocked(senderId, targetUserId),
      this.prisma.match.findFirst({
        where: {
          OR: [
            { userOneId: senderId, userTwoId: targetUserId },
            { userOneId: targetUserId, userTwoId: senderId },
          ],
          status: MatchStatus.ACTIVE,
          deletedAt: null,
          userOne: { deletedAt: null },
          userTwo: { deletedAt: null },
        },
        select: { id: true },
      }),
    ]);

    if (isBlocked) {
      this.logger.warn(
        'Message send failed: active block exists between users',
        {
          senderId,
          targetUserId,
          step: 'validate_message',
        },
      );
      throw new UserBlockedException();
    }

    if (!activeMatch) {
      this.logger.warn('Message send failed: active match required', {
        senderId,
        targetUserId,
        step: 'validate_message',
      });
      throw new ActiveMatchRequiredException();
    }

    return activeMatch;
  }

  /**
   * Idempotently resolves or creates the chat room along with its unwrapped AES-256 room DEK.
   *
   * Normalises participant order deterministically (`userOneId` / `userTwoId` via
   * `generateRoomParticipants`) so either participant resolves to the same row, generates and
   * wraps a fresh 32-byte DEK on insert, and recovers from concurrent room-creation races by
   * re-querying Supabase before unwrapping the winner's key.
   *
   * @param senderId - ULID of the initiating user.
   * @param targetUserId - ULID of the matched recipient.
   * @returns The Supabase `ChatRoomRecord` and its unwrapped 32-byte AES-256 `roomKey` buffer.
   * @throws {InternalServerErrorException} When Supabase room lookup/creation fails.
   */
  private async getOrCreateRoomWithKey(
    senderId: string,
    targetUserId: string,
  ): Promise<{ room: ChatRoomRecord; roomKey: Buffer }> {
    const { userOneId, userTwoId } = generateRoomParticipants(
      senderId,
      targetUserId,
    );

    let room: ChatRoomRecord | null = null;
    let roomKey: Buffer | null = null;

    try {
      const existing = await this.supabase
        .from('ChatRoom')
        .select('id, userOneId, userTwoId, wrappedRoomKey, roomKeyId')
        .eq('userOneId', userOneId)
        .eq('userTwoId', userTwoId)
        .maybeSingle();

      if (existing.data) {
        room = existing.data as ChatRoomRecord;
      } else {
        const rawKey = this.chatCryptoService.generateRoomKey();
        const { wrappedRoomKey, roomKeyId } =
          this.chatCryptoService.wrapRoomKey(rawKey);

        const now = new Date().toISOString();
        const response = await this.supabase
          .from('ChatRoom')
          .insert({
            userOneId,
            userTwoId,
            wrappedRoomKey,
            roomKeyId,
            updatedAt: now,
          })
          .select('id, userOneId, userTwoId, wrappedRoomKey, roomKeyId')
          .single();

        if (response.data) {
          room = response.data as ChatRoomRecord;
          roomKey = rawKey;
        } else if (response.error) {
          // Handle concurrent creation race condition
          const fallback = await this.supabase
            .from('ChatRoom')
            .select('id, userOneId, userTwoId, wrappedRoomKey, roomKeyId')
            .eq('userOneId', userOneId)
            .eq('userTwoId', userTwoId)
            .single();

          if (fallback.data) {
            room = fallback.data as ChatRoomRecord;
          } else {
            throw response.error;
          }
        }
      }
    } catch (err: unknown) {
      this.logger.error('Failed to process chat room', {
        senderId,
        targetUserId,
        step: 'get_or_create_room',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to process chat room');
    }

    if (!room) {
      this.logger.error(
        'Failed to process chat room: room not found or created',
        {
          senderId,
          targetUserId,
          step: 'get_or_create_room',
        },
      );
      throw new InternalServerErrorException('Failed to process chat room');
    }

    if (!roomKey) {
      roomKey = this.getOrUnwrapRoomKey(room);
    }

    return { room, roomKey };
  }

  /**
   * Persists an encrypted message record into Supabase.
   */
  private async insertEncryptedMessage(
    roomId: string,
    senderId: string,
    targetUserId: string,
    encryptedContent: string,
  ): Promise<Record<string, unknown>> {
    let data: unknown;
    let msgError;
    try {
      const response = await this.supabase
        .from('Message')
        .insert({
          roomId,
          senderId,
          content: encryptedContent,
        })
        .select('*')
        .single();
      data = response.data;
      msgError = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to send message', {
        roomId,
        senderId,
        targetUserId,
        step: 'send_message',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to send message');
    }

    if (msgError) {
      this.logger.error('Failed to send message', {
        roomId,
        senderId,
        targetUserId,
        step: 'send_message',
        err: serializeError(msgError),
      });
      throw new InternalServerErrorException('Failed to send message');
    }

    return data as Record<string, unknown>;
  }

  /**
   * Validates invariants, resolves/creates the room, encrypts content, persists the message,
   * and emits a domain event for notification dispatch.
   */
  async sendMessage(senderId: string, dto: CreateMessageRequestDto) {
    const { targetUserId, content } = dto;

    const activeMatch = await this.validateMessageInvariants(
      senderId,
      targetUserId,
    );

    const { room, roomKey } = await this.getOrCreateRoomWithKey(
      senderId,
      targetUserId,
    );

    const encryptedContent = this.chatCryptoService.encryptMessage(
      content,
      roomKey,
    );

    const message = await this.insertEncryptedMessage(
      room.id,
      senderId,
      targetUserId,
      encryptedContent,
    );

    const messageId =
      typeof message.id === 'string'
        ? message.id
        : typeof message.id === 'number'
          ? `${message.id}`
          : '';

    this.eventEmitter.emit(
      CHAT_MESSAGE_SENT_EVENT,
      new ChatMessageSentEvent(
        messageId,
        room.id,
        activeMatch.id,
        senderId,
        targetUserId,
        content,
      ),
    );

    return {
      ...message,
      content,
    };
  }

  /**
   * Marks counterpart messages up to the specified reference message as read.
   */
  async markMessageRead(
    userId: string,
    roomOrId: ChatRoomRecord | string,
    dto: MarkMessageReadRequestDto,
  ) {
    const room = await this.resolveRoom(userId, roomOrId);
    const roomId = room.id;
    await this.assertNotBlocked(userId, room, 'mark_message_read');

    // Fetch the reference message to get its createdAt timestamp
    let refMessage;
    let fetchError;
    try {
      const response = await this.supabase
        .from('Message')
        .select('createdAt')
        .eq('id', dto.messageId)
        .eq('roomId', roomId)
        .single();
      refMessage = response.data;
      fetchError = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to fetch reference message', {
        messageId: dto.messageId,
        roomId,
        userId,
        step: 'mark_read',
        err: serializeError(err),
      });
      throw new MessageNotFoundException(dto.messageId);
    }

    if (fetchError || !refMessage) {
      this.logger.warn('Failed to mark message read: message not found', {
        messageId: dto.messageId,
        roomId,
        userId,
        step: 'mark_read',
      });
      throw new MessageNotFoundException(dto.messageId);
    }

    // Update all unread messages in this room sent by the OTHER person, older than or equal to the ref message
    let updateError;
    try {
      const response = await this.supabase
        .from('Message')
        .update({ readAt: new Date().toISOString() })
        .eq('roomId', roomId)
        .neq('senderId', userId)
        .is('readAt', null)
        .lte('createdAt', refMessage.createdAt);
      updateError = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to mark messages as read', {
        roomId,
        userId,
        step: 'mark_read',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to mark messages as read');
    }

    if (updateError) {
      this.logger.error('Failed to mark messages as read', {
        roomId,
        userId,
        step: 'mark_read',
        err: serializeError(updateError),
      });
      throw new InternalServerErrorException('Failed to mark messages as read');
    }

    return { success: true };
  }

  /**
   * Fetches candidate messages for deletion and enforces existence and ownership invariants.
   */
  private async fetchAndValidateMessagesForDeletion(
    userId: string,
    roomId: string,
    messageIds: string[],
  ): Promise<void> {
    let messages: Array<{ id: string; senderId: string; roomId: string }>;
    let fetchError;
    try {
      const response = await this.supabase
        .from('Message')
        .select('id, senderId, roomId')
        .eq('roomId', roomId)
        .in('id', messageIds);
      messages = response.data as Array<{
        id: string;
        senderId: string;
        roomId: string;
      }>;
      fetchError = response.error;
    } catch (err: unknown) {
      this.logger.error('Failed to fetch messages for deletion', {
        roomId,
        userId,
        messageIds,
        step: 'delete_messages',
        err: serializeError(err),
      });
      throw new InternalServerErrorException(
        'Failed to verify messages for deletion',
      );
    }

    if (fetchError || !messages) {
      this.logger.error('Failed to fetch messages for deletion', {
        roomId,
        userId,
        messageIds,
        step: 'delete_messages',
        err: serializeError(fetchError),
      });
      throw new InternalServerErrorException(
        'Failed to verify messages for deletion',
      );
    }

    const foundIds = new Set(messages.map((m) => m.id));
    const missingId = messageIds.find((id) => !foundIds.has(id));
    if (missingId) {
      this.logger.warn('Message not found for deletion', {
        missingId,
        roomId,
        userId,
        step: 'delete_messages',
      });
      throw new MessageNotFoundException(missingId);
    }

    const unauthorizedMessage = messages.find((m) => m.senderId !== userId);
    if (unauthorizedMessage) {
      this.logger.warn(
        'User attempted to delete a message sent by another participant',
        {
          userId,
          roomId,
          messageId: unauthorizedMessage.id,
          senderId: unauthorizedMessage.senderId,
          step: 'delete_messages',
        },
      );
      throw new MessageDeletionForbiddenException(unauthorizedMessage.id);
    }
  }

  /**
   * Executes message deletion query in Supabase.
   */
  private async executeMessageDeletion(
    userId: string,
    roomId: string,
    messageIds: string[],
  ): Promise<number> {
    let deleteError;
    let count: number | null = null;
    try {
      const response = await this.supabase
        .from('Message')
        .delete({ count: 'exact' })
        .eq('roomId', roomId)
        .eq('senderId', userId)
        .in('id', messageIds);
      deleteError = response.error;
      count = response.count;
    } catch (err: unknown) {
      this.logger.error('Exception during message deletion', {
        roomId,
        userId,
        messageIds,
        step: 'delete_messages',
        err: serializeError(err),
      });
      throw new InternalServerErrorException('Failed to delete messages');
    }

    if (deleteError) {
      this.logger.error('Failed to delete messages', {
        roomId,
        userId,
        messageIds,
        step: 'delete_messages',
        err: serializeError(deleteError),
      });
      throw new InternalServerErrorException('Failed to delete messages');
    }

    return count ?? messageIds.length;
  }

  /**
   * Deletes one or more messages sent by the calling participant from the specified chat room.
   *
   * @param userId - ID of the calling user.
   * @param roomOrId - Chat room record (pre-validated by guard) or room ID string.
   * @param dto - Request payload containing message UUIDs to delete.
   * @returns Object indicating success and the count of deleted messages.
   * @throws {ChatRoomNotFoundException} If the room does not exist.
   * @throws {ChatRoomAccessForbiddenException} If the user is not a participant in the room.
   * @throws {MessageNotFoundException} If any requested message is not found in the room.
   * @throws {MessageDeletionForbiddenException} If any message was sent by another participant.
   */
  async deleteMessages(
    userId: string,
    roomOrId: ChatRoomRecord | string,
    dto: DeleteMessagesRequestDto,
  ): Promise<DeleteMessagesResponseDto> {
    const room = await this.resolveRoom(userId, roomOrId);
    const roomId = room.id;
    await this.assertNotBlocked(userId, room, 'delete_messages');
    const uniqueMessageIds = Array.from(new Set(dto.messageIds));

    await this.fetchAndValidateMessagesForDeletion(
      userId,
      roomId,
      uniqueMessageIds,
    );

    const deletedCount = await this.executeMessageDeletion(
      userId,
      roomId,
      uniqueMessageIds,
    );

    this.logger.event(LOG_EVENT.CHAT_MESSAGES_DELETED, {
      userId,
      roomId,
      deletedCount,
      messageIds: uniqueMessageIds,
    });

    return {
      success: true,
      deletedCount,
    };
  }

  /**
   * Event handler for when a user account is deleted.
   * Cleans up Supabase chat history (rooms and their messages via cascade)
   * where the user was a participant.
   */
  @OnEvent(USER_DELETED_EVENT, { async: true })
  async handleUserDeletedEvent(payload: UserDeletedEvent) {
    const { userId } = payload;
    try {
      const response = await this.supabase
        .from('ChatRoom')
        .delete()
        .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`);

      if (response.error) {
        this.logger.error('Failed to delete chat rooms for deleted user', {
          userId,
          step: 'delete_user_chats',
          err: serializeError(response.error),
        });
      } else {
        this.logger.event(LOG_EVENT.CHAT_HISTORY_CLEARED, { userId });
      }
    } catch (err) {
      this.logger.error('Exception while deleting chat rooms for user', {
        userId,
        step: 'delete_user_chats',
        err: serializeError(err),
      });
    }
  }

  /**
   * Exports all decrypted chat history for the specified user for DSAR data portability.
   *
   * Fetches every chat room where the user is a participant (including blocked/archived rooms),
   * unwraps room encryption keys, and decrypts all message contents.
   *
   * Redacts counterpart PII to protect third-party privacy under GDPR Article 15(4).
   *
   * @param userId - ULID of the authenticated data subject.
   * @returns Array of chat room objects with decrypted message transcripts.
   */
  async exportChatHistory(userId: string): Promise<
    Array<{
      roomId: string;
      createdAt: string;
      messages: Array<{
        id: string;
        isSender: boolean;
        content: string;
        sentAt: string;
        readAt: string | null;
      }>;
    }>
  > {
    try {
      const response = await this.supabase
        .from('ChatRoom')
        .select(
          'id, userOneId, userTwoId, wrappedRoomKey, roomKeyId, createdAt',
        )
        .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`);

      const rooms = response.data as Array<{
        id: string;
        userOneId: string;
        userTwoId: string;
        wrappedRoomKey: string;
        roomKeyId: string;
        createdAt: string;
      }> | null;

      if (response.error || !rooms) {
        this.logger.warn(
          'Failed to fetch user chat rooms from Supabase for DSAR export',
          {
            step: 'export_chat_history_fetch_rooms_error',
            userId,
            err: serializeError(response.error),
          },
        );
        return [];
      }

      const results = [];

      for (const room of rooms) {
        let roomKey: Buffer | null = null;
        try {
          if (room.wrappedRoomKey && room.roomKeyId) {
            roomKey = this.chatCryptoService.unwrapRoomKey(
              room.wrappedRoomKey,
              room.roomKeyId,
            );
          }
        } catch (keyErr) {
          this.logger.warn('Failed to unwrap room key during DSAR export', {
            step: 'export_chat_history_unwrap_key_error',
            userId,
            roomId: room.id,
            err: serializeError(keyErr),
          });
        }

        const allMessages: Array<{
          id: string;
          senderId: string;
          content: string;
          createdAt: string;
          readAt: string | null;
        }> = [];

        const PAGE_SIZE = 1000;
        let cursor: string | null = null;
        let hasMore = true;

        while (hasMore) {
          let query = this.supabase
            .from('Message')
            .select('id, senderId, content, createdAt, readAt')
            .eq('roomId', room.id)
            .order('createdAt', { ascending: true })
            .limit(PAGE_SIZE);

          if (cursor) {
            query = query.gt('createdAt', cursor);
          }

          const msgResponse = await query;
          const page =
            (msgResponse.data as Array<{
              id: string;
              senderId: string;
              content: string;
              createdAt: string;
              readAt: string | null;
            }>) || [];

          if (msgResponse.error || page.length === 0) {
            if (msgResponse.error) {
              this.logger.warn('Error fetching paginated messages in export', {
                step: 'export_chat_history_fetch_page_error',
                roomId: room.id,
                cursor,
                err: serializeError(msgResponse.error),
              });
            }
            break;
          }

          allMessages.push(...page);

          if (page.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            cursor = page[page.length - 1].createdAt;
          }
        }

        const decryptedMessages = allMessages.map((msg) => {
          let content = '[Encrypted message content unavailable]';
          if (
            roomKey &&
            this.chatCryptoService.isEncryptedMessage(msg.content)
          ) {
            try {
              content = this.chatCryptoService.decryptMessage(
                msg.content,
                roomKey,
              );
            } catch {
              content = '[Message decryption failed]';
            }
          } else if (msg.content) {
            content = msg.content;
          }

          return {
            id: msg.id,
            isSender: msg.senderId === userId,
            content,
            sentAt: msg.createdAt,
            readAt: msg.readAt ?? null,
          };
        });

        results.push({
          roomId: room.id,
          createdAt: room.createdAt,
          messages: decryptedMessages,
        });
      }

      return results;
    } catch (err: unknown) {
      this.logger.error('Unexpected error exporting chat history for DSAR', {
        step: 'export_chat_history_unexpected_error',
        userId,
        err: serializeError(err),
      });
      return [];
    }
  }
}
