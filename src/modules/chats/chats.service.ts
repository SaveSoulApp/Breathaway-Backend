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
import { AuditActionType } from '@modules/audit/dto';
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
  ChatRoomLastMessageDto,
  ChatRoomResponseDto,
  ChatRoomsResponseDto,
  ChatUnreadCountResponseDto,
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

export interface ChatRoomTimelineMetadata {
  roomId: string;
  userOneId: string;
  userTwoId: string;
  counterpartUserId: string;
  createdAt: string;
  updatedAt: string;
  firstMessageSentAt: string | null;
  firstMessageSentId: string | null;
  firstMessageReceivedAt: string | null;
  firstMessageReceivedId: string | null;
  sentCount: number;
  receivedCount: number;
}

export interface ChatTimelineMetadataResult {
  rooms: ChatRoomTimelineMetadata[];
  status: 'ok' | 'unavailable';
}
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
   * Retrieves chat rooms for the specified user ordered by recent activity (`updatedAt DESC`),
   * filtered by active blocks, and enriched with counterpart profiles, per-room unread counts,
   * and decrypted last-message previews.
   */
  async getRooms(
    userId: string,
    dto: GetRoomsRequestDto,
  ): Promise<ChatRoomsResponseDto> {
    const limit = sanitizeLimit(dto.limit);
    // Over-fetch modestly so active blocks don't shrink the returned page below `limit`.
    const fetchLimit = Math.min(100, limit * 2);
    const rawRooms = await this.fetchUserRooms(userId, fetchLimit);
    const unblockedRooms = await this.filterBlockedRooms(userId, rawRooms);
    if (unblockedRooms.length === 0) {
      return { rooms: [] };
    }

    const roomIds = unblockedRooms.map((room) => room.id);
    const [profileEnrichedRooms, previewResult] = await Promise.all([
      this.enrichRoomsWithProfiles(userId, unblockedRooms),
      this.fetchRoomPreviews(userId, unblockedRooms, roomIds),
    ]);

    const rooms: ChatRoomResponseDto[] = profileEnrichedRooms.map((room) => {
      const lastMessage = previewResult.lastMessageMap.get(room.id) ?? null;
      const createdAt = this.parseIsoDate(room.createdAt);
      const updatedAt = this.parseIsoDate(room.updatedAt);

      return {
        id: room.id,
        userOneId: room.userOneId,
        userTwoId: room.userTwoId,
        otherUser: room.otherUser,
        unreadCount: previewResult.unreadCountMap.get(room.id) ?? 0,
        lastMessage,
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      };
    });

    rooms.sort((a, b) => {
      const tsA = this.resolveRoomSortTimestamp(a);
      const tsB = this.resolveRoomSortTimestamp(b);
      return tsB - tsA;
    });

    return { rooms: rooms.slice(0, limit) };
  }

  /**
   * Computes the global unread message count and number of rooms with unread messages
   * across all non-blocked chat rooms for the authenticated user.
   */
  async getUnreadCount(userId: string): Promise<ChatUnreadCountResponseDto> {
    const rawRooms = await this.fetchAllUserRoomIdentifiers(userId);
    const unblockedRooms = await this.filterBlockedRooms(userId, rawRooms);
    if (unblockedRooms.length === 0) {
      return { unreadCount: 0, unreadRoomsCount: 0 };
    }

    const roomIds = unblockedRooms.map((room) => room.id);

    try {
      const { totalCount, roomIdSet } = await this.fetchUnreadMessageRoomIds(
        userId,
        roomIds,
        true,
      );

      return {
        unreadCount: totalCount,
        unreadRoomsCount: roomIdSet.size,
      };
    } catch (err: unknown) {
      if (err instanceof InternalServerErrorException) {
        throw err;
      }
      this.logger.error('Failed to fetch global unread chat count', {
        userId,
        step: 'get_unread_count',
        err: serializeError(err),
      });
      throw new InternalServerErrorException(
        'Failed to fetch unread chat count',
      );
    }
  }

  /**
   * Fetches raw chat rooms from Supabase where the user is a participant, ordered most-recent first.
   */
  private async fetchUserRooms(
    userId: string,
    limit: number,
  ): Promise<ChatRoomRecord[]> {
    return this.executeRoomQuery(
      () =>
        this.supabase
          .from('ChatRoom')
          .select('*')
          .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`)
          .order('updatedAt', { ascending: false })
          .limit(limit),
      { userId, limit },
      'fetch_rooms',
      'Failed to fetch chat rooms',
    );
  }

  /**
   * Fetches lightweight room participant records across all pages for global unread count aggregation.
   */
  private async fetchAllUserRoomIdentifiers(
    userId: string,
  ): Promise<ChatRoomRecord[]> {
    const pageSize = 1000;
    const allRooms: ChatRoomRecord[] = [];
    let offset = 0;

    while (true) {
      const page = await this.executeRoomQuery(
        () => {
          const base = this.supabase
            .from('ChatRoom')
            .select('id, userOneId, userTwoId')
            .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`);
          const paged = base as unknown as {
            range?: (from: number, to: number) => PromiseLike<unknown>;
          };
          return offset > 0 && typeof paged.range === 'function'
            ? paged.range(offset, offset + pageSize - 1)
            : base;
        },
        { userId, offset },
        'fetch_room_identifiers',
        'Failed to fetch unread chat count',
      );

      const valid = page.filter((r) => Boolean(r?.id));
      allRooms.push(...valid);

      if (page.length < pageSize) {
        break;
      }
      offset += page.length;
    }

    return allRooms;
  }

  /**
   * Shared executor for Supabase `ChatRoom` queries with consistent error logging and fail-closed exceptions.
   */
  private async executeRoomQuery(
    queryFactory: () => PromiseLike<unknown>,
    logContext: Record<string, unknown>,
    step: string,
    errorMessage: string,
  ): Promise<ChatRoomRecord[]> {
    let data: unknown;
    let error: unknown;
    try {
      const response = (await queryFactory()) as {
        data?: unknown;
        error?: unknown;
      };
      data = response?.data;
      error = response?.error;
    } catch (err: unknown) {
      this.logger.error(errorMessage, {
        ...logContext,
        step,
        err: serializeError(err),
      });
      throw new InternalServerErrorException(errorMessage);
    }

    if (error) {
      this.logger.error(errorMessage, {
        ...logContext,
        step,
        err: serializeError(error),
      });
      throw new InternalServerErrorException(errorMessage);
    }

    return (data as ChatRoomRecord[]) || [];
  }

  /**
   * Resolves per-room unread counts and decrypted latest message previews via single-round-trip
   * Postgres RPC (`get_room_previews`) when available, falling back to PostgREST queries otherwise.
   */
  private async fetchRoomPreviews(
    userId: string,
    rooms: ChatRoomRecord[],
    roomIds: string[],
  ): Promise<{
    unreadCountMap: Map<string, number>;
    lastMessageMap: Map<string, ChatRoomLastMessageDto | null>;
  }> {
    const rpcResult = await this.tryFetchRoomPreviewsViaRpc(
      userId,
      rooms,
      roomIds,
    );
    if (rpcResult) {
      return rpcResult;
    }

    const [unreadCountMap, lastMessageMap] = await Promise.all([
      this.fetchUnreadCountsByRoom(userId, roomIds),
      this.fetchLastMessagesByRoom(rooms),
    ]);

    return { unreadCountMap, lastMessageMap };
  }

  private async tryFetchRoomPreviewsViaRpc(
    userId: string,
    rooms: ChatRoomRecord[],
    roomIds: string[],
  ): Promise<{
    unreadCountMap: Map<string, number>;
    lastMessageMap: Map<string, ChatRoomLastMessageDto | null>;
  } | null> {
    if (typeof this.supabase.rpc !== 'function') {
      return null;
    }

    type RpcPreviewRow = {
      roomId: string;
      unreadCount: number | string | bigint | null | undefined;
      lastMessageId: string | null;
      lastMessageSenderId: string | null;
      lastMessageContent: string | null;
      lastMessageCreatedAt: string | null;
      lastMessageReadAt: string | null;
    };

    try {
      const response = await this.supabase.rpc('get_room_previews', {
        p_user_id: userId,
        p_room_ids: roomIds,
      });

      if (response?.error || !Array.isArray(response?.data)) {
        if (response?.error) {
          this.logger.warn(
            'get_room_previews RPC unavailable; falling back to PostgREST queries',
            {
              userId,
              step: 'fetch_room_previews_rpc',
              err: serializeError(response.error),
            },
          );
        }
        return null;
      }

      const roomById = new Map(rooms.map((room) => [room.id, room]));
      const unreadCountMap = new Map<string, number>();
      const lastMessageMap = new Map<string, ChatRoomLastMessageDto | null>();

      for (const row of response.data as RpcPreviewRow[]) {
        if (!row?.roomId) {
          continue;
        }
        unreadCountMap.set(
          row.roomId,
          this.parseRpcUnreadCount(row.unreadCount),
        );

        const room = roomById.get(row.roomId);
        if (
          room &&
          row.lastMessageId &&
          row.lastMessageSenderId &&
          row.lastMessageCreatedAt
        ) {
          const decryptedContent = this.decryptLastMessageContent(
            room,
            row.lastMessageContent ?? '',
          );
          const createdAt =
            this.parseIsoDate(row.lastMessageCreatedAt) ??
            (row.lastMessageCreatedAt as unknown as Date);
          const readAt = this.parseIsoDate(row.lastMessageReadAt);

          lastMessageMap.set(row.roomId, {
            id: row.lastMessageId,
            senderId: row.lastMessageSenderId,
            content: decryptedContent,
            createdAt,
            readAt,
          });
        } else {
          lastMessageMap.set(row.roomId, null);
        }
      }

      return { unreadCountMap, lastMessageMap };
    } catch (err: unknown) {
      this.logger.warn(
        'get_room_previews RPC threw; falling back to PostgREST queries',
        {
          userId,
          step: 'fetch_room_previews_rpc',
          err: serializeError(err),
        },
      );
      return null;
    }
  }

  /**
   * Normalizes Postgres `bigint` / numeric `unreadCount` values returned by RPC
   * into a safe, non-negative finite integer for TypeScript DTO mapping.
   */
  private parseRpcUnreadCount(
    value: number | string | bigint | null | undefined,
  ): number {
    if (value === null || value === undefined) {
      return 0;
    }

    let numeric: number;
    if (typeof value === 'bigint') {
      numeric = Number(value);
    } else if (typeof value === 'number') {
      numeric = value;
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) {
        return 0;
      }
      numeric = Number(trimmed);
    } else {
      return 0;
    }

    if (!Number.isFinite(numeric) || numeric <= 0) {
      return 0;
    }

    return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(numeric));
  }

  /**
   * Fetches unread message counts per room for messages sent by the counterpart participant.
   */
  private async fetchUnreadCountsByRoom(
    userId: string,
    roomIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (roomIds.length === 0) {
      return counts;
    }

    try {
      const { countsByRoomId } = await this.fetchUnreadMessageRoomIds(
        userId,
        roomIds,
        false,
      );
      return countsByRoomId;
    } catch (err: unknown) {
      this.logger.warn('Error fetching unread counts for chat rooms', {
        userId,
        roomCount: roomIds.length,
        step: 'fetch_unread_counts',
        err: serializeError(err),
      });
      return counts;
    }
  }

  /**
   * Shared paginated fetcher for unread `Message.roomId` rows across PostgREST's 1000-row cap.
   */
  private async fetchUnreadMessageRoomIds(
    userId: string,
    roomIds: string[],
    throwOnError: boolean,
  ): Promise<{
    totalCount: number;
    roomIdSet: Set<string>;
    countsByRoomId: Map<string, number>;
  }> {
    const countsByRoomId = new Map<string, number>();
    const roomIdSet = new Set<string>();

    const firstResponse = await this.supabase
      .from('Message')
      .select('roomId', { count: 'exact' })
      .in('roomId', roomIds)
      .neq('senderId', userId)
      .is('readAt', null);

    if (firstResponse?.error) {
      if (throwOnError) {
        this.logger.error('Failed to fetch global unread chat count', {
          userId,
          step: 'get_unread_count',
          err: serializeError(firstResponse.error),
        });
        throw new InternalServerErrorException(
          'Failed to fetch unread chat count',
        );
      }
      this.logger.warn('Failed to fetch unread counts for chat rooms', {
        userId,
        roomCount: roomIds.length,
        step: 'fetch_unread_counts',
        err: serializeError(firstResponse.error),
      });
      return { totalCount: 0, roomIdSet, countsByRoomId };
    }

    const firstRows = Array.isArray(firstResponse?.data)
      ? (firstResponse.data as Array<{ roomId?: string }>)
      : [];

    const recordRows = (rows: Array<{ roomId?: string }>) => {
      for (const row of rows) {
        if (row.roomId) {
          roomIdSet.add(row.roomId);
          countsByRoomId.set(
            row.roomId,
            (countsByRoomId.get(row.roomId) ?? 0) + 1,
          );
        }
      }
    };

    recordRows(firstRows);

    const expectedTotal =
      typeof firstResponse?.count === 'number'
        ? firstResponse.count
        : firstRows.length;

    if (firstRows.length > 0 && firstRows.length < expectedTotal) {
      let offset = firstRows.length;
      const pageSize = firstRows.length;
      while (offset < expectedTotal) {
        const pageResponse = await this.supabase
          .from('Message')
          .select('roomId')
          .in('roomId', roomIds)
          .neq('senderId', userId)
          .is('readAt', null)
          .range(offset, offset + pageSize - 1);

        if (pageResponse?.error) {
          break;
        }
        const pageRows = Array.isArray(pageResponse?.data)
          ? (pageResponse.data as Array<{ roomId?: string }>)
          : [];
        if (pageRows.length === 0) {
          break;
        }
        recordRows(pageRows);
        offset += pageRows.length;
      }
    }

    return {
      totalCount:
        typeof firstResponse?.count === 'number'
          ? firstResponse.count
          : firstRows.length,
      roomIdSet,
      countsByRoomId,
    };
  }

  /**
   * Fetches and decrypts the latest message preview for each room concurrently.
   */
  private async fetchLastMessagesByRoom(
    rooms: ChatRoomRecord[],
  ): Promise<Map<string, ChatRoomLastMessageDto | null>> {
    const lastMessages = new Map<string, ChatRoomLastMessageDto | null>();
    if (rooms.length === 0) {
      return lastMessages;
    }

    type RawLastMessage = {
      id: string;
      roomId: string;
      senderId: string;
      content: string;
      createdAt: string;
      readAt?: string | null;
    };

    await Promise.all(
      rooms.map(async (room) => {
        try {
          const response = await this.supabase
            .from('Message')
            .select('id, roomId, senderId, content, createdAt, readAt')
            .eq('roomId', room.id)
            .order('createdAt', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (response?.error || !response?.data) {
            if (response?.error) {
              this.logger.warn('Failed to fetch last message for chat room', {
                roomId: room.id,
                step: 'fetch_last_message',
                err: serializeError(response.error),
              });
            }
            lastMessages.set(room.id, null);
            return;
          }

          const rawMsg = response.data as RawLastMessage;
          const decryptedContent = this.decryptLastMessageContent(
            room,
            rawMsg.content,
          );
          const createdAt =
            this.parseIsoDate(rawMsg.createdAt) ??
            (rawMsg.createdAt as unknown as Date);
          const readAt = this.parseIsoDate(rawMsg.readAt);

          lastMessages.set(room.id, {
            id: rawMsg.id,
            senderId: rawMsg.senderId,
            content: decryptedContent,
            createdAt,
            readAt,
          });
        } catch (err: unknown) {
          this.logger.warn('Error fetching last message for chat room', {
            roomId: room.id,
            step: 'fetch_last_message',
            err: serializeError(err),
          });
          lastMessages.set(room.id, null);
        }
      }),
    );

    return lastMessages;
  }

  /**
   * Parses an ISO timestamp string into a `Date` instance for `TimezoneResponseInterceptor`.
   */
  private parseIsoDate(value?: string | Date | null): Date | null {
    if (!value) {
      return null;
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  /**
   * Decrypts a room's latest message content safely, returning a placeholder if the key or payload fails.
   */
  private decryptLastMessageContent(
    room: ChatRoomRecord,
    rawContent: string,
  ): string {
    if (!rawContent) {
      return '';
    }

    try {
      const roomKey = this.getOrUnwrapRoomKey(room);
      return this.chatCryptoService.decryptMessage(rawContent, roomKey);
    } catch (err: unknown) {
      this.logger.warn('Failed to decrypt last message preview', {
        roomId: room.id,
        step: 'decrypt_last_message',
        err: serializeError(err),
      });
      return '[Message unavailable]';
    }
  }

  private resolveRoomSortTimestamp(room: ChatRoomResponseDto): number {
    const candidate =
      room.lastMessage?.createdAt ?? room.updatedAt ?? room.createdAt;
    if (!candidate) {
      return 0;
    }
    const parsed =
      candidate instanceof Date
        ? candidate.getTime()
        : Date.parse(String(candidate));
    return Number.isFinite(parsed) ? parsed : 0;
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

    const message = data as Record<string, unknown>;
    const updatedAt =
      typeof message.createdAt === 'string' && message.createdAt
        ? message.createdAt
        : new Date().toISOString();
    await this.touchRoomUpdatedAt(roomId, updatedAt);

    return message;
  }

  /**
   * Advances `ChatRoom.updatedAt` after message insertion so room lists sort by latest activity.
   */
  private async touchRoomUpdatedAt(
    roomId: string,
    updatedAt: string,
  ): Promise<void> {
    try {
      const response = await this.supabase
        .from('ChatRoom')
        .update({ updatedAt })
        .eq('id', roomId);

      if (response?.error) {
        this.logger.warn('Failed to update ChatRoom.updatedAt after send', {
          roomId,
          step: 'touch_room_updated_at',
          err: serializeError(response.error),
        });
      }
    } catch (err: unknown) {
      this.logger.warn('Error updating ChatRoom.updatedAt after send', {
        roomId,
        step: 'touch_room_updated_at',
        err: serializeError(err),
      });
    }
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

    this.emitAuditLog({
      actionType: AuditActionType.CHAT_MESSAGES_DELETED,
      userId,
      resourceId: roomId,
      metadata: {
        roomId,
        deletedCount,
        messageIds: uniqueMessageIds,
      },
    });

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

  /**
   * Fetches lightweight, metadata-only chat room milestones for a user's admin timeline.
   *
   * Uses the single-round-trip `get_user_chat_timeline_metadata` RPC when deployed and
   * falls back gracefully to batched PostgREST metadata queries otherwise. Never selects
   * `wrappedRoomKey` or `Message.content`, ensuring E2EE message bodies are never exposed.
   */
  async getChatTimelineMetadata(
    userId: string,
  ): Promise<ChatTimelineMetadataResult> {
    const ctx = { userId, step: 'chat_timeline_metadata' };

    try {
      const rpcRows = await this.tryFetchChatTimelineMetadataRpc(userId);
      if (rpcRows !== null) {
        return { rooms: rpcRows, status: 'ok' };
      }

      return await this.fetchChatTimelineMetadataFallback(userId, ctx);
    } catch (err: unknown) {
      this.logger.warn(
        'Unexpected error fetching Supabase chat timeline metadata',
        {
          ...ctx,
          step: 'unexpected_error',
          err: serializeError(err),
        },
      );
      return { rooms: [], status: 'unavailable' };
    }
  }

  private async tryFetchChatTimelineMetadataRpc(
    userId: string,
  ): Promise<ChatRoomTimelineMetadata[] | null> {
    if (typeof this.supabase.rpc !== 'function') {
      return null;
    }

    const rpcResponse = await this.supabase.rpc(
      'get_user_chat_timeline_metadata',
      { p_user_id: userId },
    );

    if (rpcResponse.error || !Array.isArray(rpcResponse.data)) {
      return null;
    }

    type RpcRow = {
      roomId: string;
      userOneId: string;
      userTwoId: string;
      createdAt: string;
      updatedAt: string;
      firstMessageSentAt: string | null;
      firstMessageSentId: string | null;
      firstMessageReceivedAt: string | null;
      firstMessageReceivedId: string | null;
      sentCount: number | string;
      receivedCount: number | string;
    };

    return (rpcResponse.data as RpcRow[]).map((row) => ({
      roomId: row.roomId,
      userOneId: row.userOneId,
      userTwoId: row.userTwoId,
      counterpartUserId:
        row.userOneId === userId ? row.userTwoId : row.userOneId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      firstMessageSentAt: row.firstMessageSentAt ?? null,
      firstMessageSentId: row.firstMessageSentId ?? null,
      firstMessageReceivedAt: row.firstMessageReceivedAt ?? null,
      firstMessageReceivedId: row.firstMessageReceivedId ?? null,
      sentCount: Number(row.sentCount ?? 0),
      receivedCount: Number(row.receivedCount ?? 0),
    }));
  }

  private async fetchChatTimelineMetadataFallback(
    userId: string,
    ctx: { userId: string; step: string },
  ): Promise<ChatTimelineMetadataResult> {
    const roomsResponse = await this.supabase
      .from('ChatRoom')
      .select('id, userOneId, userTwoId, createdAt, updatedAt')
      .or(`userOneId.eq.${userId},userTwoId.eq.${userId}`);

    if (roomsResponse.error || !roomsResponse.data) {
      this.logger.warn(
        'Failed to fetch chat rooms from Supabase for timeline',
        {
          ...ctx,
          step: 'fetch_rooms',
          err: serializeError(roomsResponse.error),
        },
      );
      return { rooms: [], status: 'unavailable' };
    }

    const rawRooms = roomsResponse.data as Array<{
      id: string;
      userOneId: string;
      userTwoId: string;
      createdAt: string;
      updatedAt: string;
    }>;

    if (rawRooms.length === 0) {
      return { rooms: [], status: 'ok' };
    }

    const BATCH_SIZE = 5;
    const rooms: ChatRoomTimelineMetadata[] = [];

    for (let i = 0; i < rawRooms.length; i += BATCH_SIZE) {
      const batch = rawRooms.slice(i, i + BATCH_SIZE);
      const batchMetadata = await Promise.all(
        batch.map(async (room) => {
          const [firstSentRes, firstReceivedRes, sentCountRes, recvCountRes] =
            await Promise.all([
              this.supabase
                .from('Message')
                .select('id, createdAt')
                .eq('roomId', room.id)
                .eq('senderId', userId)
                .order('createdAt', { ascending: true })
                .limit(1),
              this.supabase
                .from('Message')
                .select('id, createdAt')
                .eq('roomId', room.id)
                .neq('senderId', userId)
                .order('createdAt', { ascending: true })
                .limit(1),
              this.supabase
                .from('Message')
                .select('id', { count: 'exact', head: true })
                .eq('roomId', room.id)
                .eq('senderId', userId),
              this.supabase
                .from('Message')
                .select('id', { count: 'exact', head: true })
                .eq('roomId', room.id)
                .neq('senderId', userId),
            ]);

          const firstSentRow = (
            firstSentRes.data as Array<{
              id: string;
              createdAt: string;
            }> | null
          )?.[0];
          const firstReceivedRow = (
            firstReceivedRes.data as Array<{
              id: string;
              createdAt: string;
            }> | null
          )?.[0];

          return {
            roomId: room.id,
            userOneId: room.userOneId,
            userTwoId: room.userTwoId,
            counterpartUserId:
              room.userOneId === userId ? room.userTwoId : room.userOneId,
            createdAt: room.createdAt,
            updatedAt: room.updatedAt,
            firstMessageSentAt: firstSentRow?.createdAt ?? null,
            firstMessageSentId: firstSentRow?.id ?? null,
            firstMessageReceivedAt: firstReceivedRow?.createdAt ?? null,
            firstMessageReceivedId: firstReceivedRow?.id ?? null,
            sentCount: sentCountRes.count ?? 0,
            receivedCount: recvCountRes.count ?? 0,
          };
        }),
      );
      rooms.push(...batchMetadata);
    }

    return { rooms, status: 'ok' };
  }
}
