import {
  CreditSource,
  IdentityType,
  IntentType,
  LikeStatus,
  MatchStatus,
} from '@prisma/client';

import { ChatRoomTimelineMetadata } from '@modules/chats/chats.service';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';
import { TimelineCreditLedgerRecord } from './monetization-timeline.mapper';
import { createTimelineNode } from './timeline-node.helpers';

export interface TimelineLikeRecord {
  id: string;
  senderUserId: string;
  targetIdentityId: string;
  intent: IntentType;
  status: LikeStatus;
  notifyRecipientAnonymously: boolean;
  senderMaskedHint: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  deletedAt: Date | null;
  targetIdentity: {
    id: string;
    type: IdentityType;
    publicValueMasked: string | null;
    userId: string | null;
  };
}

export interface TimelineMatchRecord {
  id: string;
  userOneId: string;
  userTwoId: string;
  likeOneId: string;
  likeTwoId: string;
  intentOne: IntentType;
  intentTwo: IntentType;
  userOneAcknowledgedAt: Date | null;
  userTwoAcknowledgedAt: Date | null;
  status: MatchStatus;
  matchedAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface TimelineBlockRecord {
  id: string;
  blockerUserId: string;
  blockedUserId: string | null;
  blockedPhoneHash: Uint8Array | null;
  createdAt: Date;
  deletedAt: Date | null;
}

/**
 * Maps outbound & inbound likes (with nested credit usage & lifecycle transitions),
 * matches (correlated with metadata-only Supabase chat room milestones), and
 * bidirectional blocks into timeline nodes.
 */
export function mapSocialAndChatEvents(params: {
  userId: string;
  sentLikes: TimelineLikeRecord[];
  receivedLikes: TimelineLikeRecord[];
  matches: TimelineMatchRecord[];
  blocks: TimelineBlockRecord[];
  chatRooms: ChatRoomTimelineMetadata[];
  creditLedger: TimelineCreditLedgerRecord[];
  now?: Date;
}): TimelineNode[] {
  const {
    userId,
    sentLikes,
    receivedLikes,
    matches,
    blocks,
    chatRooms,
    creditLedger,
    now = new Date(),
  } = params;

  const nodes: TimelineNode[] = [];

  const likeUsageByLikeId = new Map<string, TimelineCreditLedgerRecord>();
  for (const entry of creditLedger) {
    if (entry.source === CreditSource.LIKE_USAGE && entry.referenceId) {
      likeUsageByLikeId.set(entry.referenceId, entry);
    }
  }

  for (const like of sentLikes) {
    const targetMasked = like.targetIdentity.publicValueMasked ?? 'masked';
    const children: TimelineNode[] = [];
    const usage = likeUsageByLikeId.get(like.id);

    if (usage) {
      children.push(
        createTimelineNode({
          id: `pg:like-usage:${usage.id}`,
          occurredAt: usage.createdAt,
          category: TimelineCategory.MONETIZATION,
          eventType: TimelineEventType.CREDITS_DEDUCTED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: `Deducted ${usage.amount} credit for like`,
          summary: `Consumed ${usage.amount} credit (${usage.source})`,
          resourceType: 'CreditLedger',
          resourceId: usage.id,
          correlationId: like.id,
          metadata: {
            amount: usage.amount,
            source: usage.source,
          },
        }),
      );
    }

    if (like.status === LikeStatus.DELETED && like.deletedAt) {
      children.push(
        createTimelineNode({
          id: `pg:like:deleted:${like.id}`,
          occurredAt: like.deletedAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.LIKE_DELETED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.POSTGRES,
          title: 'Like deleted',
          summary: `User deleted pending like to ${like.targetIdentity.type} (${targetMasked})`,
          resourceType: 'Like',
          resourceId: like.id,
          correlationId: like.id,
        }),
      );
    }

    if (
      like.expiresAt &&
      like.expiresAt <= now &&
      like.status === LikeStatus.PENDING
    ) {
      children.push(
        createTimelineNode({
          id: `pg:like:expired:${like.id}`,
          occurredAt: like.expiresAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.LIKE_EXPIRED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: 'Like expired',
          summary: 'Like reached its expiration timestamp',
          resourceType: 'Like',
          resourceId: like.id,
          correlationId: like.id,
        }),
      );
    }

    nodes.push(
      createTimelineNode({
        id: `pg:like:sent:${like.id}`,
        occurredAt: like.createdAt,
        category: TimelineCategory.LIKES_AND_MATCHES,
        eventType: TimelineEventType.LIKE_SENT,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Sent ${like.intent} like to ${like.targetIdentity.type} (${targetMasked})`,
        summary: `Like status: ${like.status}${usage ? ` (-${usage.amount} credit)` : ''}`,
        resourceType: 'Like',
        resourceId: like.id,
        correlationId: like.id,
        metadata: {
          intent: like.intent,
          status: like.status,
          targetIdentityId: like.targetIdentityId,
          targetIdentityType: like.targetIdentity.type,
          targetMaskedValue: like.targetIdentity.publicValueMasked,
          targetUserId: like.targetIdentity.userId,
          notifyRecipientAnonymously: like.notifyRecipientAnonymously,
          creditsConsumed: usage?.amount ?? 0,
        },
        children,
      }),
    );
  }

  // Inbound likes (COUNTERPART -> USER)
  for (const like of receivedLikes) {
    nodes.push(
      createTimelineNode({
        id: `pg:like:received:${like.id}`,
        occurredAt: like.createdAt,
        category: TimelineCategory.LIKES_AND_MATCHES,
        eventType: TimelineEventType.LIKE_RECEIVED,
        actorType: TimelineActorType.COUNTERPART,
        source: TimelineSource.POSTGRES,
        title: `Received ${like.intent} like on ${like.targetIdentity.type}`,
        summary: `Counterpart (${like.senderUserId}) sent a ${like.intent} like (status: ${like.status})`,
        resourceType: 'Like',
        resourceId: like.id,
        correlationId: like.id,
        metadata: {
          counterpartUserId: like.senderUserId,
          intent: like.intent,
          status: like.status,
          targetIdentityType: like.targetIdentity.type,
          targetMaskedValue: like.targetIdentity.publicValueMasked,
          senderMaskedHint: like.senderMaskedHint,
        },
      }),
    );
  }

  // Index Supabase ChatRooms by counterpartUserId for correlation with Postgres Match rows
  const chatRoomByCounterpart = new Map<string, ChatRoomTimelineMetadata>();
  for (const room of chatRooms) {
    chatRoomByCounterpart.set(room.counterpartUserId, room);
  }
  const correlatedRoomIds = new Set<string>();

  for (const match of matches) {
    const isUserOne = match.userOneId === userId;
    const counterpartUserId = isUserOne ? match.userTwoId : match.userOneId;
    const myAck = isUserOne
      ? match.userOneAcknowledgedAt
      : match.userTwoAcknowledgedAt;
    const counterpartAck = isUserOne
      ? match.userTwoAcknowledgedAt
      : match.userOneAcknowledgedAt;

    const children: TimelineNode[] = [];

    if (myAck) {
      children.push(
        createTimelineNode({
          id: `pg:match:ack-user:${match.id}`,
          occurredAt: myAck,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.MATCH_ACKNOWLEDGED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.POSTGRES,
          title: 'Match acknowledged by user',
          summary: `User acknowledged match with ${counterpartUserId}`,
          resourceType: 'Match',
          resourceId: match.id,
          correlationId: match.id,
        }),
      );
    }

    if (counterpartAck) {
      children.push(
        createTimelineNode({
          id: `pg:match:ack-counterpart:${match.id}`,
          occurredAt: counterpartAck,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.MATCH_ACKNOWLEDGED,
          actorType: TimelineActorType.COUNTERPART,
          source: TimelineSource.POSTGRES,
          title: 'Match acknowledged by counterpart',
          summary: `Counterpart (${counterpartUserId}) acknowledged the match`,
          resourceType: 'Match',
          resourceId: match.id,
          correlationId: match.id,
        }),
      );
    }

    const correlatedRoom = chatRoomByCounterpart.get(counterpartUserId);
    if (correlatedRoom) {
      correlatedRoomIds.add(correlatedRoom.roomId);
      children.push(...buildChatMilestoneNodes(correlatedRoom, match.id));
    }

    if (match.status === MatchStatus.UNMATCHED) {
      children.push(
        createTimelineNode({
          id: `pg:match:unmatched:${match.id}`,
          occurredAt: match.deletedAt ?? match.updatedAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.MATCH_UNMATCHED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: 'Match dissolved (unmatched)',
          summary: `Match with ${counterpartUserId} transitioned to UNMATCHED`,
          resourceType: 'Match',
          resourceId: match.id,
          correlationId: match.id,
        }),
      );
    } else if (match.status === MatchStatus.BLOCKED) {
      children.push(
        createTimelineNode({
          id: `pg:match:blocked:${match.id}`,
          occurredAt: match.updatedAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.MATCH_BLOCKED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: 'Match blocked',
          summary: `Match with ${counterpartUserId} transitioned to BLOCKED`,
          resourceType: 'Match',
          resourceId: match.id,
          correlationId: match.id,
        }),
      );
    }

    nodes.push(
      createTimelineNode({
        id: `pg:match:${match.id}`,
        occurredAt: match.matchedAt,
        category: TimelineCategory.LIKES_AND_MATCHES,
        eventType: TimelineEventType.MATCH_CREATED,
        actorType: TimelineActorType.SYSTEM,
        source: TimelineSource.POSTGRES,
        title: `Matched with user ${counterpartUserId}`,
        summary: `Match status: ${match.status} (${match.intentOne} / ${match.intentTwo})`,
        resourceType: 'Match',
        resourceId: match.id,
        correlationId: match.id,
        metadata: {
          counterpartUserId,
          status: match.status,
          likeOneId: match.likeOneId,
          likeTwoId: match.likeTwoId,
          intentOne: match.intentOne,
          intentTwo: match.intentTwo,
          ...(correlatedRoom && { roomId: correlatedRoom.roomId }),
        },
        children,
      }),
    );
  }

  // Emit standalone CHAT nodes for any rooms whose Match row is missing/deleted
  for (const room of chatRooms) {
    if (correlatedRoomIds.has(room.roomId)) {
      continue;
    }
    nodes.push(...buildChatMilestoneNodes(room, room.roomId));
  }

  // Bidirectional Blocks
  for (const block of blocks) {
    const isOutbound = block.blockerUserId === userId;
    const isPhoneBlock = Boolean(block.blockedPhoneHash);
    const counterpartId = isOutbound
      ? block.blockedUserId
      : block.blockerUserId;

    nodes.push(
      createTimelineNode({
        id: `pg:block:created:${block.id}`,
        occurredAt: block.createdAt,
        category: TimelineCategory.BLOCKS,
        eventType: TimelineEventType.BLOCK_CREATED,
        actorType: isOutbound
          ? TimelineActorType.USER
          : TimelineActorType.COUNTERPART,
        source: TimelineSource.POSTGRES,
        title: isOutbound
          ? isPhoneBlock && !counterpartId
            ? 'Blocked phone number'
            : `Blocked user ${counterpartId ?? 'unknown'}`
          : `Blocked by user ${counterpartId ?? 'unknown'}`,
        summary: isOutbound
          ? 'Customer initiated a block'
          : 'Counterpart blocked the customer',
        resourceType: 'Block',
        resourceId: block.id,
        correlationId: block.id,
        metadata: {
          direction: isOutbound ? 'OUTBOUND' : 'INBOUND',
          counterpartUserId: counterpartId,
          isPhoneBlock,
        },
      }),
    );

    if (block.deletedAt) {
      nodes.push(
        createTimelineNode({
          id: `pg:block:deleted:${block.id}`,
          occurredAt: block.deletedAt,
          category: TimelineCategory.BLOCKS,
          eventType: TimelineEventType.BLOCK_DELETED,
          actorType: isOutbound
            ? TimelineActorType.USER
            : TimelineActorType.COUNTERPART,
          source: TimelineSource.POSTGRES,
          title: isOutbound
            ? `Unblocked ${counterpartId ?? 'phone number'}`
            : `Unblocked by ${counterpartId ?? 'counterpart'}`,
          summary: isOutbound
            ? 'Customer removed a block'
            : 'Counterpart removed a block on the customer',
          resourceType: 'Block',
          resourceId: block.id,
          correlationId: block.id,
          metadata: {
            direction: isOutbound ? 'OUTBOUND' : 'INBOUND',
            counterpartUserId: counterpartId,
            isPhoneBlock,
          },
        }),
      );
    }
  }

  return nodes;
}

function buildChatMilestoneNodes(
  room: ChatRoomTimelineMetadata,
  correlationId: string,
): TimelineNode[] {
  const milestones: TimelineNode[] = [];
  const roomCreatedAt = new Date(room.createdAt);

  milestones.push(
    createTimelineNode({
      id: `supa:room:created:${room.roomId}`,
      occurredAt: roomCreatedAt,
      category: TimelineCategory.CHAT,
      eventType: TimelineEventType.CHAT_ROOM_CREATED,
      actorType: TimelineActorType.SYSTEM,
      source: TimelineSource.SUPABASE,
      title: 'Chat room created',
      summary: `Chat room ${room.roomId} opened with ${room.counterpartUserId} (sent: ${room.sentCount}, received: ${room.receivedCount})`,
      resourceType: 'ChatRoom',
      resourceId: room.roomId,
      correlationId,
      metadata: {
        roomId: room.roomId,
        counterpartUserId: room.counterpartUserId,
        sentCount: room.sentCount,
        receivedCount: room.receivedCount,
      },
    }),
  );

  if (room.firstMessageSentAt) {
    milestones.push(
      createTimelineNode({
        id: `supa:room:first-sent:${room.roomId}`,
        occurredAt: new Date(room.firstMessageSentAt),
        category: TimelineCategory.CHAT,
        eventType: TimelineEventType.FIRST_MESSAGE_SENT,
        actorType: TimelineActorType.USER,
        source: TimelineSource.SUPABASE,
        title: 'First message sent',
        summary: `Customer sent first message in room ${room.roomId}`,
        resourceType: 'Message',
        resourceId: room.firstMessageSentId,
        correlationId: room.roomId,
        metadata: {
          roomId: room.roomId,
          counterpartUserId: room.counterpartUserId,
          totalSentInRoom: room.sentCount,
        },
      }),
    );
  }

  if (room.firstMessageReceivedAt) {
    milestones.push(
      createTimelineNode({
        id: `supa:room:first-received:${room.roomId}`,
        occurredAt: new Date(room.firstMessageReceivedAt),
        category: TimelineCategory.CHAT,
        eventType: TimelineEventType.FIRST_MESSAGE_RECEIVED,
        actorType: TimelineActorType.COUNTERPART,
        source: TimelineSource.SUPABASE,
        title: 'First message received',
        summary: `Counterpart (${room.counterpartUserId}) sent first reply in room ${room.roomId}`,
        resourceType: 'Message',
        resourceId: room.firstMessageReceivedId,
        correlationId: room.roomId,
        metadata: {
          roomId: room.roomId,
          counterpartUserId: room.counterpartUserId,
          totalReceivedInRoom: room.receivedCount,
        },
      }),
    );
  }

  return milestones;
}
