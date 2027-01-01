import {
  CreditSource,
  CreditTransactionType,
  IdentityType,
  IntentType,
  LikeStatus,
  MatchStatus,
} from '@prisma/client';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { mapSocialAndChatEvents } from '../mappers';

describe('mapSocialAndChatEvents', () => {
  const userId = 'user-1';
  const counterpartId = 'user-2';

  it('correlates Match with metadata-only Supabase ChatRoom milestones and nests LIKE_USAGE under Like', () => {
    const nodes = mapSocialAndChatEvents({
      userId,
      sentLikes: [
        {
          id: 'like-sent-1',
          senderUserId: userId,
          targetIdentityId: 'ident-2',
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.MATCHED,
          notifyRecipientAnonymously: true,
          senderMaskedHint: null,
          createdAt: new Date('2026-01-02T14:00:00.000Z'),
          expiresAt: null,
          deletedAt: null,
          targetIdentity: {
            id: 'ident-2',
            type: IdentityType.INSTAGRAM,
            publicValueMasked: '@c••••t',
            userId: counterpartId,
          },
        },
      ],
      receivedLikes: [
        {
          id: 'like-recv-1',
          senderUserId: counterpartId,
          targetIdentityId: 'ident-1',
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          notifyRecipientAnonymously: true,
          senderMaskedHint: '+91••••1111',
          createdAt: new Date('2026-01-02T12:00:00.000Z'),
          expiresAt: null,
          deletedAt: null,
          targetIdentity: {
            id: 'ident-1',
            type: IdentityType.PHONE,
            publicValueMasked: '+91••••3210',
            userId,
          },
        },
      ],
      matches: [
        {
          id: 'match-1',
          userOneId: userId,
          userTwoId: counterpartId,
          likeOneId: 'like-sent-1',
          likeTwoId: 'like-recv-1',
          intentOne: IntentType.RELATIONSHIP,
          intentTwo: IntentType.RELATIONSHIP,
          userOneAcknowledgedAt: new Date('2026-01-03T10:05:00.000Z'),
          userTwoAcknowledgedAt: null,
          status: MatchStatus.ACTIVE,
          matchedAt: new Date('2026-01-03T10:00:00.000Z'),
          updatedAt: new Date('2026-01-03T10:05:00.000Z'),
          deletedAt: null,
        },
      ],
      blocks: [
        {
          id: 'block-in-1',
          blockerUserId: counterpartId,
          blockedUserId: userId,
          blockedPhoneHash: null,
          createdAt: new Date('2026-01-04T09:00:00.000Z'),
          deletedAt: null,
        },
      ],
      chatRooms: [
        {
          roomId: 'room-uuid-1',
          userOneId: userId,
          userTwoId: counterpartId,
          counterpartUserId: counterpartId,
          createdAt: '2026-01-03T10:06:00.000Z',
          updatedAt: '2026-01-03T10:15:00.000Z',
          firstMessageSentAt: '2026-01-03T10:07:00.000Z',
          firstMessageSentId: 'msg-1',
          firstMessageReceivedAt: '2026-01-03T10:15:00.000Z',
          firstMessageReceivedId: 'msg-2',
          sentCount: 3,
          receivedCount: 2,
        },
      ],
      creditLedger: [
        {
          id: 'cl-1',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like-sent-1',
          expiresAt: null,
          createdAt: new Date('2026-01-02T14:00:00.000Z'),
        },
      ],
    });

    const sentLikeNode = nodes.find(
      (n) => n.eventType === TimelineEventType.LIKE_SENT,
    )!;
    expect(sentLikeNode.children).toHaveLength(1);
    expect(sentLikeNode.children[0].eventType).toBe(
      TimelineEventType.CREDITS_DEDUCTED,
    );

    const recvLikeNode = nodes.find(
      (n) => n.eventType === TimelineEventType.LIKE_RECEIVED,
    )!;
    expect(recvLikeNode.actorType).toBe(TimelineActorType.COUNTERPART);
    expect(recvLikeNode.metadata?.targetMaskedValue).toBe('+91••••3210');

    const matchNode = nodes.find(
      (n) => n.eventType === TimelineEventType.MATCH_CREATED,
    )!;
    expect(matchNode.metadata?.roomId).toBe('room-uuid-1');
    expect(matchNode.children.map((c) => c.eventType)).toEqual([
      TimelineEventType.MATCH_ACKNOWLEDGED,
      TimelineEventType.CHAT_ROOM_CREATED,
      TimelineEventType.FIRST_MESSAGE_SENT,
      TimelineEventType.FIRST_MESSAGE_RECEIVED,
    ]);
    const firstMsgSent = matchNode.children.find(
      (c) => c.eventType === TimelineEventType.FIRST_MESSAGE_SENT,
    )!;
    expect(firstMsgSent.source).toBe(TimelineSource.SUPABASE);
    expect(firstMsgSent.metadata?.roomId).toBe('room-uuid-1');
    expect(firstMsgSent.metadata).not.toHaveProperty('content');

    const blockNode = nodes.find(
      (n) => n.category === TimelineCategory.BLOCKS,
    )!;
    expect(blockNode.actorType).toBe(TimelineActorType.COUNTERPART);
    expect(blockNode.metadata?.direction).toBe('INBOUND');
  });
});
