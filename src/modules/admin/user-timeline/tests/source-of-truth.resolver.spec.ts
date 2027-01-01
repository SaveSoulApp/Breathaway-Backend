import { IdentityType, LikeStatus, UserStatus } from '@prisma/client';

import { AuditActionType } from '@modules/audit/dto';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { createTimelineNode } from '../mappers';
import {
  BIGQUERY_TIMELINE_ACTION_TYPES,
  SOURCE_OF_TRUTH_POLICY,
  SourceOfTruthContext,
  SourceOfTruthResolver,
} from '../source-of-truth.resolver';

describe('SourceOfTruthResolver', () => {
  const userId = '01JQ8ZC5X9T7VBN3KDME4RGWFA';

  const baseContext: SourceOfTruthContext = {
    user: {
      id: userId,
      countryCode: 'IN',
      status: UserStatus.ACTIVE,
      suspendedUntil: null,
      bannedAt: null,
      statusReason: null,
      createdAt: new Date('2026-01-01T10:00:00.000Z'),
      deletedAt: null,
    },
    profile: {
      id: 'prof-1',
      gender: null,
      createdAt: new Date('2026-01-01T10:05:00.000Z'),
      updatedAt: new Date('2026-01-01T10:05:00.000Z'),
    },
    identities: [
      {
        id: 'ident-1',
        type: IdentityType.PHONE,
        publicValueMasked: '+91••••3210',
        isVerified: true,
        verifiedAt: new Date('2026-01-01T10:00:00.000Z'),
        createdAt: new Date('2026-01-01T10:00:00.000Z'),
        deletedAt: null,
      },
    ],
    authCredentials: [],
    consents: [],
    sentLikes: [],
    matches: [],
    blocks: [],
    bigQueryStatus: 'ok',
    now: new Date('2026-02-01T00:00:00.000Z'),
  };

  it('defines an explicit ownership policy for every AuditActionType', () => {
    for (const action of Object.values(AuditActionType)) {
      expect(SOURCE_OF_TRUTH_POLICY[action]).toBeDefined();
    }
  });

  it('ignores POSTGRES_ONLY actions from BigQuery and enriches USER_REGISTERED without duplicating', () => {
    const pgRegistered = createTimelineNode({
      id: `pg:user:registered:${userId}`,
      occurredAt: baseContext.user.createdAt,
      category: TimelineCategory.AUTH_AND_ACCOUNT,
      eventType: TimelineEventType.USER_REGISTERED,
      actorType: TimelineActorType.USER,
      source: TimelineSource.POSTGRES,
      title: 'Account registered',
      summary: 'User account created',
      resourceType: 'User',
      resourceId: userId,
      metadata: { countryCode: 'IN' },
    });

    const parsed = SourceOfTruthResolver.parseBigQueryRows([
      {
        message_id: 'bq-1',
        publish_time: '2026-01-01T10:00:01.000Z',
        data: {
          actionType: AuditActionType.USER_REGISTERED,
          userId,
          ipAddress: '203.0.113.10',
          metadata: { method: 'PHONE' },
        },
      },
      {
        message_id: 'bq-2',
        publish_time: '2026-01-02T14:00:01.000Z',
        data: {
          actionType: AuditActionType.LIKE_CREATED,
          userId,
          resourceId: 'like-1',
        },
      },
      {
        message_id: 'bq-3',
        publish_time: '2026-01-03T09:00:00.000Z',
        data: {
          actionType: AuditActionType.PAYMENT_DISPUTED,
          userId,
          resourceId: 'dispute-1',
        },
      },
    ]);

    const merged = SourceOfTruthResolver.resolveAndMerge(
      [pgRegistered],
      parsed,
      baseContext,
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].metadata).toEqual({
      countryCode: 'IN',
      method: 'PHONE',
      ipAddress: '203.0.113.10',
    });
  });

  it('skips USER_LOGIN rows tagged with isRegistration=true and maps discrete logins', () => {
    const parsed = SourceOfTruthResolver.parseBigQueryRows([
      {
        message_id: 'bq-reg-login',
        publish_time: '2026-01-01T10:00:01.000Z',
        data: {
          actionType: AuditActionType.USER_LOGIN,
          userId,
          metadata: { isRegistration: true, authMethod: 'PHONE' },
        },
      },
      {
        message_id: 'bq-real-login',
        publish_time: '2026-01-05T11:30:00.000Z',
        data: {
          actionType: AuditActionType.USER_LOGIN,
          userId,
          occurredAt: '2026-01-05T11:29:59.000Z',
          ipAddress: '198.51.100.5',
          metadata: { authMethod: 'PHONE' },
        },
      },
    ]);

    const merged = SourceOfTruthResolver.resolveAndMerge(
      [],
      parsed,
      baseContext,
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].eventType).toBe(TimelineEventType.USER_LOGIN);
    expect(merged[0].occurredAt).toEqual(new Date('2026-01-05T11:29:59.000Z'));
  });

  it('suppresses duplicate LIKE_DELETED when Postgres owns current cycle, but keeps prior resurrected cycle', () => {
    const ctxWithLike: SourceOfTruthContext = {
      ...baseContext,
      sentLikes: [
        {
          id: 'like-active',
          senderUserId: userId,
          targetIdentityId: 'ident-target-1',
          intent: 'RELATIONSHIP',
          status: LikeStatus.DELETED,
          notifyRecipientAnonymously: true,
          senderMaskedHint: null,
          createdAt: new Date('2026-01-10T10:00:00.000Z'),
          expiresAt: null,
          deletedAt: new Date('2026-01-11T10:00:00.000Z'),
          targetIdentity: {
            id: 'ident-target-1',
            type: IdentityType.INSTAGRAM,
            publicValueMasked: '@t••••r',
            userId: null,
          },
        },
      ],
    };

    const parsed = SourceOfTruthResolver.parseBigQueryRows([
      {
        message_id: 'bq-prior-delete',
        publish_time: '2026-01-05T10:00:00.000Z',
        data: {
          actionType: AuditActionType.LIKE_DELETED,
          userId,
          resourceId: 'like-active',
        },
      },
      {
        message_id: 'bq-current-delete',
        publish_time: '2026-01-11T10:00:02.000Z',
        data: {
          actionType: AuditActionType.LIKE_DELETED,
          userId,
          resourceId: 'like-active',
        },
      },
    ]);

    const merged = SourceOfTruthResolver.resolveAndMerge(
      [],
      parsed,
      ctxWithLike,
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('bq:bq-prior-delete');
    expect(merged[0].eventType).toBe(TimelineEventType.LIKE_DELETED);
  });

  it('recovers detached identities and deleted matches from BigQuery after account soft-delete', () => {
    const deletedCtx: SourceOfTruthContext = {
      ...baseContext,
      user: {
        ...baseContext.user,
        deletedAt: new Date('2026-01-20T12:00:00.000Z'),
      },
      identities: [],
      matches: [],
    };

    const parsed = SourceOfTruthResolver.parseBigQueryRows([
      {
        message_id: 'bq-ig-verified',
        publish_time: '2026-01-04T09:00:00.000Z',
        data: {
          actionType: AuditActionType.IDENTITY_VERIFIED,
          userId,
          resourceId: 'ident-detached-ig',
          metadata: { identityType: 'INSTAGRAM', maskedValue: '@a••••z' },
        },
      },
      {
        message_id: 'bq-match-deleted',
        publish_time: '2026-01-06T16:00:00.000Z',
        data: {
          actionType: AuditActionType.MATCH_RESOLVED,
          userId,
          resourceId: 'match-deleted-1',
        },
      },
    ]);

    const merged = SourceOfTruthResolver.resolveAndMerge(
      [],
      parsed,
      deletedCtx,
    );

    expect(merged).toHaveLength(2);
    expect(merged.map((m) => m.eventType)).toEqual([
      TimelineEventType.IDENTITY_VERIFIED,
      TimelineEventType.MATCH_CREATED,
    ]);
  });

  it('enables session fallback when BigQuery is unavailable or session predates 365-day window', () => {
    const now = new Date('2027-01-01T00:00:00.000Z');
    const recentSession = new Date('2026-12-01T00:00:00.000Z');
    const oldSession = new Date('2025-11-01T00:00:00.000Z');

    expect(
      SourceOfTruthResolver.shouldIncludeSessionFallback(
        recentSession,
        'ok',
        now,
      ),
    ).toBe(false);
    expect(
      SourceOfTruthResolver.shouldIncludeSessionFallback(oldSession, 'ok', now),
    ).toBe(true);
    expect(
      SourceOfTruthResolver.shouldIncludeSessionFallback(
        recentSession,
        'unavailable',
        now,
      ),
    ).toBe(true);
  });

  it('uses disputeHoldOpenedAt instead of future suspendedUntil for SUSPENDED moderation fallback', () => {
    const disputeOpened = new Date('2026-01-12T10:00:00.000Z');
    const suspendedCtx: SourceOfTruthContext = {
      ...baseContext,
      user: {
        ...baseContext.user,
        status: UserStatus.SUSPENDED,
        suspendedUntil: new Date('2027-12-31T00:00:00.000Z'),
        statusReason: 'DISPUTE_HOLD',
      },
      disputeHoldOpenedAt: disputeOpened,
    };

    const merged = SourceOfTruthResolver.resolveAndMerge([], [], suspendedCtx);
    expect(merged).toHaveLength(1);
    expect(merged[0].eventType).toBe(TimelineEventType.USER_MODERATION_UPDATED);
    expect(merged[0].occurredAt).toEqual(disputeOpened);
  });

  it('strips legacy sensitive metadata keys and excludes POSTGRES_ONLY actions from BIGQUERY_TIMELINE_ACTION_TYPES', () => {
    expect(BIGQUERY_TIMELINE_ACTION_TYPES).not.toContain(
      AuditActionType.LIKE_CREATED,
    );
    expect(BIGQUERY_TIMELINE_ACTION_TYPES).toContain(
      AuditActionType.USER_LOGIN,
    );

    const parsed = SourceOfTruthResolver.parseBigQueryRows([
      {
        message_id: 'bq-legacy-1',
        publish_time: '2026-01-10T10:00:00.000Z',
        data: {
          actionType: AuditActionType.USER_LOGIN,
          userId,
          metadata: {
            authMethod: 'PHONE',
            token: 'secret-jwt',
            email: 'raw@example.com',
            publicValueHash: 'abc123',
          },
        },
      },
    ]);

    const merged = SourceOfTruthResolver.resolveAndMerge(
      [],
      parsed,
      baseContext,
    );
    expect(merged[0].metadata).toEqual({ authMethod: 'PHONE' });
  });
});
