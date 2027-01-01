import {
  DevicePlatform,
  LegalConsentContext,
  LegalDocumentType,
  UserStatus,
} from '@prisma/client';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';
import { createTimelineNode } from './timeline-node.helpers';

export interface TimelineUserRecord {
  id: string;
  countryCode: string | null;
  status: UserStatus;
  suspendedUntil: Date | null;
  bannedAt: Date | null;
  statusReason: string | null;
  createdAt: Date;
  deletedAt: Date | null;
}

export interface TimelineLegalConsentRecord {
  id: string;
  documentType: LegalDocumentType;
  version: string;
  context: LegalConsentContext;
  platform: DevicePlatform;
  ipAddress: string | null;
  acceptedAt: Date;
}

export interface TimelineDeviceRecord {
  id: string;
  platform: DevicePlatform;
  deviceId: string | null;
  appVersion: string | null;
  isActive: boolean;
  createdAt: Date;
}

export interface TimelineSessionRecord {
  id: string;
  familyId: string;
  deviceId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
}

/**
 * Maps Postgres account registration/deletion, legal consents, devices, and
 * fallback session logins into timeline nodes.
 */
export function mapAuthAndAccountEvents(params: {
  user: TimelineUserRecord;
  legalConsents: TimelineLegalConsentRecord[];
  devices: TimelineDeviceRecord[];
  fallbackSessions: TimelineSessionRecord[];
}): TimelineNode[] {
  const { user, legalConsents, devices, fallbackSessions } = params;
  const nodes: TimelineNode[] = [];

  nodes.push(
    createTimelineNode({
      id: `pg:user:registered:${user.id}`,
      occurredAt: user.createdAt,
      category: TimelineCategory.AUTH_AND_ACCOUNT,
      eventType: TimelineEventType.USER_REGISTERED,
      actorType: TimelineActorType.USER,
      source: TimelineSource.POSTGRES,
      title: 'Account registered',
      summary: user.countryCode
        ? `User account created (country: ${user.countryCode})`
        : 'User account created',
      resourceType: 'User',
      resourceId: user.id,
      metadata: {
        countryCode: user.countryCode,
      },
    }),
  );

  if (user.deletedAt) {
    nodes.push(
      createTimelineNode({
        id: `pg:user:deleted:${user.id}`,
        occurredAt: user.deletedAt,
        category: TimelineCategory.AUTH_AND_ACCOUNT,
        eventType: TimelineEventType.ACCOUNT_DELETED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: 'Account soft-deleted',
        summary: 'User account was soft-deleted',
        resourceType: 'User',
        resourceId: user.id,
      }),
    );
  }

  for (const consent of legalConsents) {
    nodes.push(
      createTimelineNode({
        id: `pg:legal:${consent.id}`,
        occurredAt: consent.acceptedAt,
        category: TimelineCategory.AUTH_AND_ACCOUNT,
        eventType: TimelineEventType.LEGAL_CONSENT_RECORDED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Accepted ${consent.documentType} (${consent.version})`,
        summary: `Accepted ${consent.documentType} v${consent.version} via ${consent.context} on ${consent.platform}`,
        resourceType: 'UserLegalConsent',
        resourceId: consent.id,
        metadata: {
          documentType: consent.documentType,
          version: consent.version,
          context: consent.context,
          platform: consent.platform,
          ipAddress: consent.ipAddress,
        },
      }),
    );
  }

  for (const device of devices) {
    nodes.push(
      createTimelineNode({
        id: `pg:device:${device.id}`,
        occurredAt: device.createdAt,
        category: TimelineCategory.AUTH_AND_ACCOUNT,
        eventType: TimelineEventType.DEVICE_REGISTERED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Registered ${device.platform} device`,
        summary: `Registered ${device.platform} device${device.appVersion ? ` (app v${device.appVersion})` : ''}`,
        resourceType: 'Device',
        resourceId: device.id,
        metadata: {
          platform: device.platform,
          deviceId: device.deviceId,
          appVersion: device.appVersion,
          isActive: device.isActive,
        },
      }),
    );
  }

  // Deduplicate fallback sessions by familyId (earliest row per login lineage)
  const earliestByFamily = new Map<string, TimelineSessionRecord>();
  for (const session of fallbackSessions) {
    const existing = earliestByFamily.get(session.familyId);
    if (!existing || session.createdAt < existing.createdAt) {
      earliestByFamily.set(session.familyId, session);
    }
  }

  for (const session of earliestByFamily.values()) {
    nodes.push(
      createTimelineNode({
        id: `pg:session-login:${session.familyId}`,
        occurredAt: session.createdAt,
        category: TimelineCategory.AUTH_AND_ACCOUNT,
        eventType: TimelineEventType.USER_LOGIN,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: 'User signed in (session fallback)',
        summary: `Authenticated session started${session.deviceId ? ` on device ${session.deviceId}` : ''}`,
        resourceType: 'UserSession',
        resourceId: session.id,
        correlationId: session.familyId,
        metadata: {
          familyId: session.familyId,
          deviceId: session.deviceId,
          ipAddress: session.ipAddress,
          userAgent: session.userAgent,
          fallbackSource: true,
        },
      }),
    );
  }

  return nodes;
}
