import { LikeStatus, UserStatus } from '@prisma/client';

import { AuditActionType, AuditActorType } from '@modules/audit/dto';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from './enums';
import { ParsedBigQueryAuditRow, TimelineNode } from './interfaces';
import {
  createTimelineNode,
  TimelineAuthCredentialRecord,
  TimelineBlockRecord,
  TimelineConsentLedgerRecord,
  TimelineIdentityRecord,
  TimelineLikeRecord,
  TimelineMatchRecord,
  TimelineProfileRecord,
  TimelineUserRecord,
} from './mappers';

export type AuditSourceOwnership =
  | 'POSTGRES_ONLY'
  | 'POSTGRES_ENRICH_ONLY'
  | 'BIGQUERY_SOLE_SOURCE'
  | 'BIGQUERY_GAP_FILL';

/**
 * Explicit, declarative Source-of-Truth policy per `AuditActionType`.
 * Every action has an intentional, non-ambiguous ownership rule so no event
 * is silently duplicated across PostgreSQL, Supabase, and BigQuery.
 */
export const SOURCE_OF_TRUTH_POLICY: Record<
  AuditActionType,
  AuditSourceOwnership
> = {
  // Postgres-only (rich relational / append-only ledger models exist)
  [AuditActionType.LEGAL_CONSENT_RECORDED]: 'POSTGRES_ONLY',
  [AuditActionType.LEGAL_DOCUMENT_PUBLISHED]: 'POSTGRES_ONLY',
  [AuditActionType.DEVICE_REGISTERED]: 'POSTGRES_ONLY',
  [AuditActionType.PROFILE_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_ORDER_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.PURCHASE_TRIGGERED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_FAILED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_EXPIRED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_REFUNDED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_DISPUTED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_INQUIRY_OPENED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_INQUIRY_CLOSED]: 'POSTGRES_ONLY',
  [AuditActionType.PAYMENT_DISPUTE_RESOLVED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_DISPUTE_RESOLVED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_DISPUTE_HOLD_LIFTED]: 'POSTGRES_ONLY',
  [AuditActionType.CREDITS_GRANTED]: 'POSTGRES_ONLY',
  [AuditActionType.CREDITS_REVOKED]: 'POSTGRES_ONLY',
  [AuditActionType.CREDITS_RESTORED]: 'POSTGRES_ONLY',
  [AuditActionType.CREDITS_EXPIRED]: 'POSTGRES_ONLY',
  [AuditActionType.USAGE_TRIGGERED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_RENEWED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_CANCELLED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_GRACE_PERIOD_ENTERED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_BILLING_RECOVERED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_EXPIRED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_REVOKED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_PLAN_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_PLAN_UPDATED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_PLAN_PRICE_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_PLAN_PRICE_UPDATED]: 'POSTGRES_ONLY',
  [AuditActionType.SUBSCRIPTION_PLAN_PRICE_DELETED]: 'POSTGRES_ONLY',
  [AuditActionType.LIKE_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.LIKE_RESTORED]: 'POSTGRES_ONLY',
  [AuditActionType.MATCH_ACKNOWLEDGED]: 'POSTGRES_ONLY',
  [AuditActionType.MATCH_RESTORED]: 'POSTGRES_ONLY',
  [AuditActionType.USER_REPORT_CREATED]: 'POSTGRES_ONLY',
  [AuditActionType.USER_REPORT_REVIEWED]: 'POSTGRES_ONLY',
  [AuditActionType.DSAR_EXPORT_REQUESTED]: 'POSTGRES_ONLY',
  [AuditActionType.DSAR_EXPORT_COMPLETED]: 'POSTGRES_ONLY',
  [AuditActionType.DSAR_EXPORT_FAILED]: 'POSTGRES_ONLY',
  [AuditActionType.SOCIAL_IDENTITY_VERIFIED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_DATABASE_TRUNCATED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_TOTP_ENROLLED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_TOTP_BACKUP_CODES_REGENERATED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_USER_PROVISIONED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_USER_STATUS_UPDATED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_TOTP_RESET]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_NOTIFICATION_DISPATCHED]: 'POSTGRES_ONLY',
  [AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED]: 'POSTGRES_ONLY',

  // Postgres primary; BigQuery only enriches existing Postgres nodes
  [AuditActionType.USER_REGISTERED]: 'POSTGRES_ENRICH_ONLY',
  [AuditActionType.ACCOUNT_DELETED]: 'POSTGRES_ENRICH_ONLY',
  [AuditActionType.ADMIN_ACCOUNT_DELETED]: 'POSTGRES_ENRICH_ONLY',

  // BigQuery sole source (transient or hard-deleted in Postgres/Supabase)
  [AuditActionType.USER_LOGIN]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.USER_LOGOUT]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.SESSION_FAMILY_REVOKED]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.DEVICE_DELETED]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.USAGE_DENIED]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.IDENTITY_OTP_SENT]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.OTP_VERIFIED]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.CHAT_MESSAGES_DELETED]: 'BIGQUERY_SOLE_SOURCE',
  [AuditActionType.LIKE_LABEL_UPDATED]: 'BIGQUERY_SOLE_SOURCE',

  // Deterministic gap-fill: BigQuery supplies overwritten / resurrected / detached history
  [AuditActionType.PROFILE_UPDATED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.PREFERENCES_UPDATED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.LIKE_DELETED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.LIKE_WITHDRAWN]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.LIKE_VOIDED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.BLOCK_CREATED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.BLOCK_DELETED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.IDENTITY_CREATED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.IDENTITY_VERIFIED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.IDENTITY_UPDATED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.IDENTITY_DELETED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.MATCH_RESOLVED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.MATCH_UNMATCHED]: 'BIGQUERY_GAP_FILL',
  [AuditActionType.USER_MODERATION_UPDATED]: 'BIGQUERY_GAP_FILL',
};

const MATCH_TOLERANCE_MS = 5_000;
const BIGQUERY_RETENTION_DAYS = 365;

const LEGACY_SENSITIVE_METADATA_KEYS = new Set([
  'publicValueHash',
  'token',
  'refreshToken',
  'accessToken',
  'password',
  'otp',
  'secret',
  'rawPayload',
  'platformId',
  'publicValue',
  'email',
  'phone',
  'phoneNumber',
]);

/**
 * Subset of `AuditActionType` values that BigQuery is permitted to contribute
 * (either sole-source, gap-fill, or metadata enrichment). Passing this list to
 * BigQuery prevents high-volume `POSTGRES_ONLY` events from crowding out logins
 * or profile updates within `LIMIT 1000`.
 */
export const BIGQUERY_TIMELINE_ACTION_TYPES: string[] = Object.entries(
  SOURCE_OF_TRUTH_POLICY,
)
  .filter(([, policy]) => policy !== 'POSTGRES_ONLY')
  .map(([actionType]) => actionType);

export interface SourceOfTruthContext {
  user: TimelineUserRecord;
  profile: TimelineProfileRecord | null;
  identities: TimelineIdentityRecord[];
  authCredentials: TimelineAuthCredentialRecord[];
  consents: TimelineConsentLedgerRecord[];
  sentLikes: TimelineLikeRecord[];
  matches: TimelineMatchRecord[];
  blocks: TimelineBlockRecord[];
  disputeHoldOpenedAt?: Date | null;
  bigQueryStatus: 'ok' | 'unavailable';
  now?: Date;
}

/**
 * Pure deterministic resolver applying `SOURCE_OF_TRUTH_POLICY` to merge
 * Postgres/Supabase nodes with BigQuery audit rows without duplicating events.
 */
export class SourceOfTruthResolver {
  static parseBigQueryRows(
    rawRows: Array<Record<string, unknown>>,
  ): ParsedBigQueryAuditRow[] {
    const parsed: ParsedBigQueryAuditRow[] = [];

    for (const row of rawRows) {
      const data = parseJsonRecord(row.data);
      const attributes = parseJsonRecord(row.attributes);
      const publishTime = parseBigQueryTimestamp(row.publish_time);
      const actionType =
        readString(data?.actionType) ??
        readString(attributes?.actionType) ??
        '';
      const userId = readString(data?.userId) ?? '';

      if (!actionType || !userId || !publishTime) {
        continue;
      }

      const explicitOccurredAt = parseBigQueryTimestamp(data?.occurredAt);
      const metadata = parseJsonRecord(data?.metadata) ?? {};

      parsed.push({
        messageId:
          readString(row.message_id) ??
          `${actionType}-${publishTime.toISOString()}`,
        publishTime,
        occurredAt: explicitOccurredAt ?? publishTime,
        actionType,
        userId,
        resourceId: readString(data?.resourceId) ?? null,
        actorType: readString(data?.actorType) ?? null,
        actorId: readString(data?.actorId) ?? null,
        ipAddress: readString(data?.ipAddress) ?? null,
        metadata,
      });
    }

    return parsed;
  }

  /**
   * Filters Postgres fallback `UserSession` records so sessions already covered by
   * BigQuery `USER_LOGIN` events are not duplicated.
   */
  static shouldIncludeSessionFallback(
    sessionCreatedAt: Date,
    bigQueryStatus: 'ok' | 'unavailable',
    now: Date = new Date(),
  ): boolean {
    if (bigQueryStatus === 'unavailable') {
      return true;
    }
    const bigQueryWindowStart = new Date(
      now.getTime() - BIGQUERY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    return sessionCreatedAt < bigQueryWindowStart;
  }

  /**
   * Enriches existing Postgres nodes (e.g., registration & deletion) and appends
   * strictly permitted BigQuery-owned / gap-fill timeline nodes.
   */
  static resolveAndMerge(
    postgresAndSupabaseNodes: TimelineNode[],
    bigQueryRows: ParsedBigQueryAuditRow[],
    context: SourceOfTruthContext,
  ): TimelineNode[] {
    const nodes = [...postgresAndSupabaseNodes];

    const knownIdentityIds = new Set<string>([
      ...context.identities.map((i) => i.id),
      ...context.authCredentials.map((c) => c.identityId),
    ]);
    const likesById = new Map(context.sentLikes.map((l) => [l.id, l]));
    const matchesById = new Map(context.matches.map((m) => [m.id, m]));
    const blocksById = new Map(context.blocks.map((b) => [b.id, b]));

    const bqProfileUpdatedTimes: Date[] = [];
    const bqModerationStatuses = new Set<string>();

    // Index primary Postgres nodes eligible for metadata enrichment
    const pgRegisteredNode = nodes.find(
      (n) => n.id === `pg:user:registered:${context.user.id}`,
    );
    const pgDeletedNode = nodes.find(
      (n) => n.id === `pg:user:deleted:${context.user.id}`,
    );

    for (const row of bigQueryRows) {
      const action = row.actionType as AuditActionType;
      const policy = SOURCE_OF_TRUTH_POLICY[action];

      if (!policy || policy === 'POSTGRES_ONLY') {
        continue;
      }

      if (policy === 'POSTGRES_ENRICH_ONLY') {
        this.enrichPostgresNode(row, action, pgRegisteredNode, pgDeletedNode);
        continue;
      }

      if (policy === 'BIGQUERY_SOLE_SOURCE') {
        const mapped = this.mapBigQuerySoleSourceRow(row, action);
        if (mapped) {
          nodes.push(mapped);
        }
        continue;
      }

      // BIGQUERY_GAP_FILL
      const gapNode = this.resolveGapFillRow(row, action, {
        context,
        knownIdentityIds,
        likesById,
        matchesById,
        blocksById,
        bqProfileUpdatedTimes,
        bqModerationStatuses,
      });
      if (gapNode) {
        nodes.push(gapNode);
      }
    }

    // Fallback: if UserProfile was updated after creation and BigQuery has no matching PROFILE_UPDATED
    if (
      context.profile &&
      context.profile.updatedAt.getTime() >
        context.profile.createdAt.getTime() + 1_000
    ) {
      const hasMatchingBqProfileUpdate = bqProfileUpdatedTimes.some(
        (t) =>
          Math.abs(t.getTime() - context.profile!.updatedAt.getTime()) <=
          MATCH_TOLERANCE_MS,
      );
      if (!hasMatchingBqProfileUpdate) {
        nodes.push(
          createTimelineNode({
            id: `pg:profile:updated:${context.profile.id}`,
            occurredAt: context.profile.updatedAt,
            category: TimelineCategory.PROFILE_AND_IDENTITY,
            eventType: TimelineEventType.PROFILE_UPDATED,
            actorType: TimelineActorType.USER,
            source: TimelineSource.POSTGRES,
            title: 'Profile updated',
            summary: 'User updated profile details',
            resourceType: 'UserProfile',
            resourceId: context.profile.id,
            metadata: { fallbackSource: true },
          }),
        );
      }
    }

    // Fallback: if User is currently SUSPENDED or BANNED and BigQuery lacked the transition.
    // Never use `suspendedUntil` (a future expiry timestamp) or mutable `now`.
    if (
      context.user.status !== UserStatus.ACTIVE &&
      !bqModerationStatuses.has(context.user.status)
    ) {
      const statusTime =
        context.user.status === UserStatus.BANNED
          ? (context.user.bannedAt ?? context.user.createdAt)
          : (context.disputeHoldOpenedAt ?? context.user.createdAt);
      nodes.push(
        createTimelineNode({
          id: `pg:user:moderation:${context.user.id}:${context.user.status}`,
          occurredAt: statusTime,
          category: TimelineCategory.MODERATION_AND_SAFETY,
          eventType: TimelineEventType.USER_MODERATION_UPDATED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: `Account status: ${context.user.status}`,
          summary: context.user.statusReason
            ? `Status set to ${context.user.status}: ${context.user.statusReason}`
            : `Account status set to ${context.user.status}`,
          resourceType: 'User',
          resourceId: context.user.id,
          metadata: {
            status: context.user.status,
            suspendedUntil: context.user.suspendedUntil?.toISOString() ?? null,
            bannedAt: context.user.bannedAt?.toISOString() ?? null,
            reason: context.user.statusReason,
            fallbackSource: true,
          },
        }),
      );
    }

    return nodes;
  }

  private static enrichPostgresNode(
    row: ParsedBigQueryAuditRow,
    action: AuditActionType,
    pgRegisteredNode?: TimelineNode,
    pgDeletedNode?: TimelineNode,
  ): void {
    if (action === AuditActionType.USER_REGISTERED && pgRegisteredNode) {
      const method = readString(row.metadata.method);
      pgRegisteredNode.metadata = {
        ...pgRegisteredNode.metadata,
        ...(method && { method }),
        ...(row.ipAddress && { ipAddress: row.ipAddress }),
      };
      return;
    }

    if (
      (action === AuditActionType.ACCOUNT_DELETED ||
        action === AuditActionType.ADMIN_ACCOUNT_DELETED) &&
      pgDeletedNode
    ) {
      const reason = readString(row.metadata.reason);
      const deletionType = readString(row.metadata.deletionType);
      const adminEmail = readString(row.metadata.adminEmail);
      if (action === AuditActionType.ADMIN_ACCOUNT_DELETED) {
        pgDeletedNode.eventType = TimelineEventType.ADMIN_ACCOUNT_DELETED;
        pgDeletedNode.actorType = TimelineActorType.ADMIN;
        pgDeletedNode.title = 'Account soft-deleted by admin';
        pgDeletedNode.summary = reason
          ? `Admin deleted account: ${reason}`
          : 'Admin deleted user account';
      }
      pgDeletedNode.metadata = {
        ...pgDeletedNode.metadata,
        ...(deletionType && { deletionType }),
        ...(reason && { reason }),
        ...(adminEmail && { adminEmail }),
      };
    }
  }

  private static mapBigQuerySoleSourceRow(
    row: ParsedBigQueryAuditRow,
    action: AuditActionType,
  ): TimelineNode | null {
    const id = `bq:${row.messageId}`;
    const actorType = resolveActorType(row.actorType, TimelineActorType.USER);

    switch (action) {
      case AuditActionType.USER_LOGIN: {
        if (row.metadata.isRegistration === true) {
          return null;
        }
        const authMethod = readString(row.metadata.authMethod);
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.AUTH_AND_ACCOUNT,
          eventType: TimelineEventType.USER_LOGIN,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: 'User signed in',
          summary: `Authenticated${authMethod ? ` via ${authMethod}` : ''}${row.ipAddress ? ` from ${row.ipAddress}` : ''}`,
          resourceType: 'UserSession',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.USER_LOGOUT:
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.AUTH_AND_ACCOUNT,
          eventType: TimelineEventType.USER_LOGOUT,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: 'User signed out / session revoked',
          summary:
            readString(row.metadata.step) === 'revoke_other_sessions'
              ? 'Signed out of other sessions'
              : 'User session ended',
          resourceType: 'UserSession',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });

      case AuditActionType.SESSION_FAMILY_REVOKED:
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.AUTH_AND_ACCOUNT,
          eventType: TimelineEventType.SESSION_FAMILY_REVOKED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.BIGQUERY,
          title: 'Session family revoked (token reuse detected)',
          summary: 'Security containment terminated refresh token family',
          resourceType: 'UserSession',
          resourceId: row.resourceId,
          correlationId: readString(row.metadata.familyId),
          metadata: sanitizeBqMetadata(row),
        });

      case AuditActionType.DEVICE_DELETED:
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.AUTH_AND_ACCOUNT,
          eventType: TimelineEventType.DEVICE_DELETED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: 'Device removed',
          summary: 'Customer deregistered a device',
          resourceType: 'Device',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });

      case AuditActionType.USAGE_DENIED:
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.MONETIZATION,
          eventType: TimelineEventType.USAGE_DENIED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.BIGQUERY,
          title: 'Credit usage denied',
          summary:
            readString(row.metadata.reason) ??
            'Action blocked due to insufficient credits',
          resourceType: 'CreditLedger',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });

      case AuditActionType.IDENTITY_OTP_SENT:
      case AuditActionType.OTP_VERIFIED: {
        const isSent = action === AuditActionType.IDENTITY_OTP_SENT;
        const channel =
          readString(row.metadata.channel) ??
          readString(row.metadata.identityType) ??
          'OTP';
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: isSent
            ? TimelineEventType.IDENTITY_OTP_SENT
            : TimelineEventType.OTP_VERIFIED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: isSent
            ? `Verification OTP sent (${channel})`
            : `OTP verified (${channel})`,
          summary: isSent
            ? `Verification challenge initiated for ${channel}`
            : `Verification challenge completed for ${channel}`,
          resourceType: 'Identity',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.CHAT_MESSAGES_DELETED: {
        const roomId = readString(row.metadata.roomId) ?? row.resourceId;
        const deletedCount =
          typeof row.metadata.deletedCount === 'number'
            ? row.metadata.deletedCount
            : 1;
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.CHAT,
          eventType: TimelineEventType.CHAT_MESSAGES_DELETED,
          actorType,
          source: TimelineSource.BIGQUERY,
          title: `Deleted ${deletedCount} chat message(s)`,
          summary: `Customer deleted ${deletedCount} message(s) in room ${roomId ?? 'unknown'}`,
          resourceType: 'ChatRoom',
          resourceId: roomId,
          correlationId: roomId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.LIKE_LABEL_UPDATED:
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: TimelineEventType.LIKE_LABEL_UPDATED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title:
            row.metadata.labelCleared === true
              ? 'Cleared like label'
              : 'Updated like label',
          summary:
            `Personal label ${row.metadata.labelCleared === true ? 'cleared' : 'updated'} on like ${row.resourceId ?? ''}`.trim(),
          resourceType: 'Like',
          resourceId: row.resourceId,
          correlationId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });

      default:
        return null;
    }
  }

  private static resolveGapFillRow(
    row: ParsedBigQueryAuditRow,
    action: AuditActionType,
    state: {
      context: SourceOfTruthContext;
      knownIdentityIds: Set<string>;
      likesById: Map<string, TimelineLikeRecord>;
      matchesById: Map<string, TimelineMatchRecord>;
      blocksById: Map<string, TimelineBlockRecord>;
      bqProfileUpdatedTimes: Date[];
      bqModerationStatuses: Set<string>;
    },
  ): TimelineNode | null {
    const id = `bq:${row.messageId}`;

    switch (action) {
      case AuditActionType.PROFILE_UPDATED: {
        state.bqProfileUpdatedTimes.push(row.occurredAt);
        const updatedFields = Array.isArray(row.metadata.updatedFields)
          ? (row.metadata.updatedFields as string[])
          : [];
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: TimelineEventType.PROFILE_UPDATED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: 'Profile updated',
          summary:
            updatedFields.length > 0
              ? `Updated profile fields: ${updatedFields.join(', ')}`
              : 'User updated profile details',
          resourceType: 'UserProfile',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.PREFERENCES_UPDATED: {
        const hasConsentMatch = state.context.consents.some(
          (c) =>
            Math.abs(c.createdAt.getTime() - row.occurredAt.getTime()) <=
            MATCH_TOLERANCE_MS,
        );
        if (hasConsentMatch) {
          return null;
        }
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: TimelineEventType.CONSENT_UPDATED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: 'Notification preferences updated',
          summary: 'Customer updated communication preferences',
          resourceType: 'NotificationPreference',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.LIKE_DELETED:
      case AuditActionType.LIKE_WITHDRAWN:
      case AuditActionType.LIKE_VOIDED: {
        const pgLike = row.resourceId
          ? state.likesById.get(row.resourceId)
          : undefined;
        // Skip when Postgres owns the current non-resurrected cycle
        if (pgLike) {
          const isPriorCycle =
            pgLike.status === LikeStatus.PENDING ||
            row.occurredAt.getTime() <
              pgLike.createdAt.getTime() - MATCH_TOLERANCE_MS;
          if (!isPriorCycle) {
            return null;
          }
        }
        const eventType =
          action === AuditActionType.LIKE_DELETED
            ? TimelineEventType.LIKE_DELETED
            : action === AuditActionType.LIKE_WITHDRAWN
              ? TimelineEventType.LIKE_WITHDRAWN
              : TimelineEventType.LIKE_VOIDED;
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType,
          actorType:
            action === AuditActionType.LIKE_VOIDED
              ? TimelineActorType.SYSTEM
              : TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: `Historical ${eventType.replaceAll('_', ' ').toLowerCase()}`,
          summary:
            `Prior lifecycle event on like ${row.resourceId ?? ''}`.trim(),
          resourceType: 'Like',
          resourceId: row.resourceId,
          correlationId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.BLOCK_CREATED:
      case AuditActionType.BLOCK_DELETED: {
        const pgBlock = row.resourceId
          ? state.blocksById.get(row.resourceId)
          : undefined;
        if (pgBlock) {
          const isPriorCycle =
            row.occurredAt.getTime() <
              pgBlock.createdAt.getTime() - MATCH_TOLERANCE_MS ||
            (action === AuditActionType.BLOCK_DELETED &&
              pgBlock.deletedAt === null);
          if (!isPriorCycle) {
            return null;
          }
        }
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.BLOCKS,
          eventType:
            action === AuditActionType.BLOCK_CREATED
              ? TimelineEventType.BLOCK_CREATED
              : TimelineEventType.BLOCK_DELETED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title:
            action === AuditActionType.BLOCK_CREATED
              ? 'Historical block created'
              : 'Historical block removed',
          summary: `Prior block lifecycle event (${row.resourceId ?? 'unknown'})`,
          resourceType: 'Block',
          resourceId: row.resourceId,
          correlationId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.IDENTITY_CREATED:
      case AuditActionType.IDENTITY_VERIFIED:
      case AuditActionType.IDENTITY_UPDATED:
      case AuditActionType.IDENTITY_DELETED: {
        if (row.resourceId && state.knownIdentityIds.has(row.resourceId)) {
          return null;
        }
        const identityType =
          readString(row.metadata.identityType) ?? 'IDENTITY';
        const maskedValue = readString(row.metadata.maskedValue) ?? 'masked';
        const eventType =
          action === AuditActionType.IDENTITY_CREATED
            ? TimelineEventType.IDENTITY_CREATED
            : action === AuditActionType.IDENTITY_VERIFIED
              ? TimelineEventType.IDENTITY_VERIFIED
              : action === AuditActionType.IDENTITY_UPDATED
                ? TimelineEventType.IDENTITY_UPDATED
                : TimelineEventType.IDENTITY_UNLINKED;
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType,
          actorType: TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: `${eventType.replaceAll('_', ' ')} (${identityType})`,
          summary: `${identityType} (${maskedValue}) — historical detached identity`,
          resourceType: 'Identity',
          resourceId: row.resourceId,
          correlationId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.MATCH_RESOLVED:
      case AuditActionType.MATCH_UNMATCHED: {
        const matchId = row.resourceId ?? readString(row.metadata.matchId);
        if (matchId && state.matchesById.has(matchId)) {
          return null;
        }
        const isResolved = action === AuditActionType.MATCH_RESOLVED;
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.LIKES_AND_MATCHES,
          eventType: isResolved
            ? TimelineEventType.MATCH_CREATED
            : TimelineEventType.MATCH_UNMATCHED,
          actorType: isResolved
            ? TimelineActorType.SYSTEM
            : TimelineActorType.USER,
          source: TimelineSource.BIGQUERY,
          title: isResolved
            ? 'Historical match formed'
            : 'Historical match unmatched',
          summary:
            `Match ${matchId ?? ''} (no longer in active Postgres table)`.trim(),
          resourceType: 'Match',
          resourceId: matchId,
          correlationId: matchId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      case AuditActionType.USER_MODERATION_UPDATED: {
        const status = readString(row.metadata.status);
        if (status) {
          state.bqModerationStatuses.add(status);
        }
        const actorType = resolveActorType(
          row.actorType,
          readString(row.metadata.adminIdentifier) ||
            readString(row.metadata.adminEmail)
            ? TimelineActorType.ADMIN
            : TimelineActorType.SYSTEM,
        );
        return createTimelineNode({
          id,
          occurredAt: row.occurredAt,
          category: TimelineCategory.MODERATION_AND_SAFETY,
          eventType: TimelineEventType.USER_MODERATION_UPDATED,
          actorType,
          source: TimelineSource.BIGQUERY,
          title: `Moderation status → ${status ?? 'UPDATED'}`,
          summary:
            readString(row.metadata.reason) ??
            `Account moderation status updated to ${status ?? 'unknown'}`,
          resourceType: 'User',
          resourceId: row.resourceId,
          metadata: sanitizeBqMetadata(row),
        });
      }

      default:
        return null;
    }
  }
}

function resolveActorType(
  rawActorType: string | null,
  fallback: TimelineActorType,
): TimelineActorType {
  if (rawActorType === AuditActorType.ADMIN) return TimelineActorType.ADMIN;
  if (rawActorType === AuditActorType.SYSTEM) return TimelineActorType.SYSTEM;
  if (rawActorType === AuditActorType.USER) return TimelineActorType.USER;
  return fallback;
}

function sanitizeBqMetadata(
  row: ParsedBigQueryAuditRow,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row.metadata)) {
    if (!LEGACY_SENSITIVE_METADATA_KEYS.has(key)) {
      cleaned[key] = value;
    }
  }
  if (row.ipAddress && !cleaned.ipAddress) {
    cleaned.ipAddress = row.ipAddress;
  }
  return cleaned;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseBigQueryTimestamp(raw: unknown): Date | null {
  if (!raw) {
    return null;
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof raw === 'object' && 'value' in raw) {
    const val = (raw as { value?: unknown }).value;
    if (typeof val === 'string' || typeof val === 'number') {
      const parsed = new Date(val);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
  }
  return null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}
