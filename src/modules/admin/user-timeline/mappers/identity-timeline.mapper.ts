import {
  AuthCredentialType,
  ConsentChannel,
  ConsentSource,
  GenderType,
  IdentityType,
} from '@prisma/client';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';
import { createTimelineNode } from './timeline-node.helpers';

export interface TimelineProfileRecord {
  id: string;
  gender: GenderType | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TimelineIdentityRecord {
  id: string;
  type: IdentityType;
  publicValueMasked: string | null;
  isVerified: boolean;
  verifiedAt: Date | null;
  createdAt: Date;
  deletedAt: Date | null;
}

export interface TimelineAuthCredentialRecord {
  id: string;
  type: AuthCredentialType;
  valueMasked: string | null;
  isPrimary: boolean;
  identityId: string;
  createdAt: Date;
  deletedAt: Date | null;
}

export interface TimelineConsentLedgerRecord {
  id: string;
  channel: ConsentChannel;
  consentGranted: boolean;
  source: ConsentSource;
  ipAddress: string | null;
  createdAt: Date;
}

/**
 * Maps Postgres profile creation, identity links/verifications/unlinkings,
 * and communication consent ledger entries into timeline nodes.
 */
export function mapProfileAndIdentityEvents(params: {
  profile: TimelineProfileRecord | null;
  identities: TimelineIdentityRecord[];
  authCredentials: TimelineAuthCredentialRecord[];
  consents: TimelineConsentLedgerRecord[];
}): TimelineNode[] {
  const { profile, identities, authCredentials, consents } = params;
  const nodes: TimelineNode[] = [];

  if (profile) {
    nodes.push(
      createTimelineNode({
        id: `pg:profile:created:${profile.id}`,
        occurredAt: profile.createdAt,
        category: TimelineCategory.PROFILE_AND_IDENTITY,
        eventType: TimelineEventType.PROFILE_CREATED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: 'Profile created',
        summary: 'User created their profile',
        resourceType: 'UserProfile',
        resourceId: profile.id,
        metadata: {
          gender: profile.gender,
        },
      }),
    );
  }

  const seenIdentityIds = new Set<string>();

  for (const identity of identities) {
    seenIdentityIds.add(identity.id);
    const masked = identity.publicValueMasked ?? 'masked';

    nodes.push(
      createTimelineNode({
        id: `pg:identity:created:${identity.id}`,
        occurredAt: identity.createdAt,
        category: TimelineCategory.PROFILE_AND_IDENTITY,
        eventType: TimelineEventType.IDENTITY_CREATED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Linked ${identity.type} identity`,
        summary: `Added ${identity.type} identity (${masked})`,
        resourceType: 'Identity',
        resourceId: identity.id,
        correlationId: identity.id,
        metadata: {
          identityType: identity.type,
          maskedValue: identity.publicValueMasked,
          isVerified: identity.isVerified,
        },
      }),
    );

    if (identity.verifiedAt) {
      nodes.push(
        createTimelineNode({
          id: `pg:identity:verified:${identity.id}`,
          occurredAt: identity.verifiedAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: TimelineEventType.IDENTITY_VERIFIED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.POSTGRES,
          title: `Verified ${identity.type} identity`,
          summary: `Verified ${identity.type} identity (${masked})`,
          resourceType: 'Identity',
          resourceId: identity.id,
          correlationId: identity.id,
          metadata: {
            identityType: identity.type,
            maskedValue: identity.publicValueMasked,
          },
        }),
      );
    }

    if (identity.deletedAt) {
      nodes.push(
        createTimelineNode({
          id: `pg:identity:deleted:${identity.id}`,
          occurredAt: identity.deletedAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: TimelineEventType.IDENTITY_UNLINKED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.POSTGRES,
          title: `Removed ${identity.type} identity`,
          summary: `Unlinked ${identity.type} identity (${masked})`,
          resourceType: 'Identity',
          resourceId: identity.id,
          correlationId: identity.id,
          metadata: {
            identityType: identity.type,
            maskedValue: identity.publicValueMasked,
          },
        }),
      );
    }
  }

  // Soft-deleted accounts detach Identity.userId = null while keeping AuthCredential.userId.
  for (const cred of authCredentials) {
    if (seenIdentityIds.has(cred.identityId)) {
      continue;
    }

    const masked = cred.valueMasked ?? 'masked';
    nodes.push(
      createTimelineNode({
        id: `pg:credential:created:${cred.id}`,
        occurredAt: cred.createdAt,
        category: TimelineCategory.PROFILE_AND_IDENTITY,
        eventType: TimelineEventType.IDENTITY_CREATED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Linked ${cred.type} credential`,
        summary: `Linked ${cred.type} login credential (${masked})`,
        resourceType: 'AuthCredential',
        resourceId: cred.identityId,
        correlationId: cred.identityId,
        metadata: {
          identityType: cred.type,
          maskedValue: cred.valueMasked,
          isPrimary: cred.isPrimary,
        },
      }),
    );

    if (cred.deletedAt) {
      nodes.push(
        createTimelineNode({
          id: `pg:credential:deleted:${cred.id}`,
          occurredAt: cred.deletedAt,
          category: TimelineCategory.PROFILE_AND_IDENTITY,
          eventType: TimelineEventType.IDENTITY_UNLINKED,
          actorType: TimelineActorType.USER,
          source: TimelineSource.POSTGRES,
          title: `Unlinked ${cred.type} credential`,
          summary: `Deactivated ${cred.type} login credential (${masked})`,
          resourceType: 'AuthCredential',
          resourceId: cred.identityId,
          correlationId: cred.identityId,
          metadata: {
            identityType: cred.type,
            maskedValue: cred.valueMasked,
          },
        }),
      );
    }
  }

  for (const consent of consents) {
    const actionWord = consent.consentGranted ? 'Opted in to' : 'Opted out of';
    nodes.push(
      createTimelineNode({
        id: `pg:consent:${consent.id}`,
        occurredAt: consent.createdAt,
        category: TimelineCategory.PROFILE_AND_IDENTITY,
        eventType: TimelineEventType.CONSENT_UPDATED,
        actorType:
          consent.source === ConsentSource.ADMIN_OVERRIDE
            ? TimelineActorType.ADMIN
            : TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `${actionWord} ${consent.channel} notifications`,
        summary: `${actionWord} ${consent.channel} via ${consent.source}`,
        resourceType: 'ConsentLedger',
        resourceId: consent.id,
        metadata: {
          channel: consent.channel,
          consentGranted: consent.consentGranted,
          source: consent.source,
          ipAddress: consent.ipAddress,
        },
      }),
    );
  }

  return nodes;
}
