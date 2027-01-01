import {
  DsarExportStatus,
  UserReportReason,
  UserReportStatus,
  WhatsAppDeliveryStatus,
} from '@prisma/client';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';
import { createTimelineNode } from './timeline-node.helpers';

export interface TimelineUserReportRecord {
  id: string;
  reporterUserId: string;
  reportedUserId: string;
  roomId: string | null;
  messageId: string | null;
  reason: UserReportReason;
  status: UserReportStatus;
  reviewedByAdminId: string | null;
  reviewNotes: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

export interface TimelineWhatsAppTrackerRecord {
  id: string;
  notificationType: string;
  status: WhatsAppDeliveryStatus;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  retryCount: number;
  lastSentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TimelineDsarExportRecord {
  id: string;
  status: DsarExportStatus;
  errorMessage: string | null;
  requestedAt: Date;
  completedAt: Date | null;
}

export interface TimelineNotificationRecord {
  id: string;
  type: string;
  category: string;
  title: string;
  isRead: boolean;
  readAt: Date | null;
  createdAt: Date;
}

/**
 * Maps abuse reports (submitted & received), WhatsApp delivery failures,
 * DSAR data export requests, and optional in-app notifications into timeline nodes.
 */
export function mapModerationAndCommsEvents(params: {
  userId: string;
  submittedReports: TimelineUserReportRecord[];
  receivedReports: TimelineUserReportRecord[];
  whatsAppFailures: TimelineWhatsAppTrackerRecord[];
  dsarExports: TimelineDsarExportRecord[];
  notifications: TimelineNotificationRecord[];
}): TimelineNode[] {
  const {
    submittedReports,
    receivedReports,
    whatsAppFailures,
    dsarExports,
    notifications,
  } = params;

  const nodes: TimelineNode[] = [];

  for (const report of submittedReports) {
    nodes.push(
      createTimelineNode({
        id: `pg:report:submitted:${report.id}`,
        occurredAt: report.createdAt,
        category: TimelineCategory.MODERATION_AND_SAFETY,
        eventType: TimelineEventType.USER_REPORT_SUBMITTED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Submitted abuse report (${report.reason})`,
        summary: `Reported user ${report.reportedUserId} for ${report.reason} (status: ${report.status})`,
        resourceType: 'UserReport',
        resourceId: report.id,
        correlationId: report.roomId ?? report.id,
        metadata: {
          reportedUserId: report.reportedUserId,
          reason: report.reason,
          status: report.status,
          roomId: report.roomId,
          messageId: report.messageId,
        },
      }),
    );
  }

  for (const report of receivedReports) {
    const children: TimelineNode[] = [];
    if (report.reviewedAt) {
      children.push(
        createTimelineNode({
          id: `pg:report:reviewed:${report.id}`,
          occurredAt: report.reviewedAt,
          category: TimelineCategory.MODERATION_AND_SAFETY,
          eventType: TimelineEventType.USER_REPORT_REVIEWED,
          actorType: TimelineActorType.ADMIN,
          source: TimelineSource.POSTGRES,
          title: `Abuse report reviewed (${report.status})`,
          summary: `Admin ${report.reviewedByAdminId ?? 'unknown'} resolved report as ${report.status}`,
          resourceType: 'UserReport',
          resourceId: report.id,
          correlationId: report.roomId ?? report.id,
          metadata: {
            reviewedByAdminId: report.reviewedByAdminId,
            status: report.status,
            reviewNotes: report.reviewNotes,
          },
        }),
      );
    }

    nodes.push(
      createTimelineNode({
        id: `pg:report:received:${report.id}`,
        occurredAt: report.createdAt,
        category: TimelineCategory.MODERATION_AND_SAFETY,
        eventType: TimelineEventType.USER_REPORT_RECEIVED,
        actorType: TimelineActorType.COUNTERPART,
        source: TimelineSource.POSTGRES,
        title: `Reported by user (${report.reason})`,
        summary: `Counterpart ${report.reporterUserId} reported this user for ${report.reason} (status: ${report.status})`,
        resourceType: 'UserReport',
        resourceId: report.id,
        correlationId: report.roomId ?? report.id,
        metadata: {
          reporterUserId: report.reporterUserId,
          reason: report.reason,
          status: report.status,
          roomId: report.roomId,
          messageId: report.messageId,
        },
        children,
      }),
    );
  }

  for (const tracker of whatsAppFailures) {
    nodes.push(
      createTimelineNode({
        id: `pg:wa-failed:${tracker.id}`,
        occurredAt:
          tracker.lastSentAt ?? tracker.updatedAt ?? tracker.createdAt,
        category: TimelineCategory.COMMUNICATIONS,
        eventType: TimelineEventType.WHATSAPP_DELIVERY_FAILED,
        actorType: TimelineActorType.SYSTEM,
        source: TimelineSource.POSTGRES,
        title: `WhatsApp delivery failed (${tracker.notificationType})`,
        summary: `Status ${tracker.status} after ${tracker.retryCount} retries${tracker.lastErrorCode ? ` (code: ${tracker.lastErrorCode})` : ''}`,
        resourceType: 'WhatsAppDeliveryTracker',
        resourceId: tracker.id,
        metadata: {
          notificationType: tracker.notificationType,
          status: tracker.status,
          retryCount: tracker.retryCount,
          lastErrorCode: tracker.lastErrorCode,
          lastErrorMessage: tracker.lastErrorMessage,
        },
      }),
    );
  }

  for (const exp of dsarExports) {
    const children: TimelineNode[] = [];
    if (exp.completedAt) {
      const isFailed = exp.status === DsarExportStatus.FAILED;
      children.push(
        createTimelineNode({
          id: `pg:dsar:done:${exp.id}`,
          occurredAt: exp.completedAt,
          category: TimelineCategory.MODERATION_AND_SAFETY,
          eventType: isFailed
            ? TimelineEventType.DSAR_EXPORT_FAILED
            : TimelineEventType.DSAR_EXPORT_COMPLETED,
          actorType: TimelineActorType.SYSTEM,
          source: TimelineSource.POSTGRES,
          title: isFailed ? 'DSAR export failed' : 'DSAR export completed',
          summary: isFailed
            ? `Data export failed: ${exp.errorMessage ?? 'unknown error'}`
            : 'Data portability archive generated',
          resourceType: 'DsarExport',
          resourceId: exp.id,
          correlationId: exp.id,
        }),
      );
    }

    nodes.push(
      createTimelineNode({
        id: `pg:dsar:req:${exp.id}`,
        occurredAt: exp.requestedAt,
        category: TimelineCategory.MODERATION_AND_SAFETY,
        eventType: TimelineEventType.DSAR_EXPORT_REQUESTED,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: 'DSAR data export requested',
        summary: `GDPR/CCPA data export status: ${exp.status}`,
        resourceType: 'DsarExport',
        resourceId: exp.id,
        correlationId: exp.id,
        metadata: {
          status: exp.status,
        },
        children,
      }),
    );
  }

  for (const notif of notifications) {
    nodes.push(
      createTimelineNode({
        id: `pg:notif:${notif.id}`,
        occurredAt: notif.createdAt,
        category: TimelineCategory.COMMUNICATIONS,
        eventType: TimelineEventType.NOTIFICATION_SENT,
        actorType: TimelineActorType.SYSTEM,
        source: TimelineSource.POSTGRES,
        title: notif.title,
        summary: `In-app ${notif.type} notification (${notif.isRead ? 'read' : 'unread'})`,
        resourceType: 'Notification',
        resourceId: notif.id,
        metadata: {
          type: notif.type,
          category: notif.category,
          isRead: notif.isRead,
          readAt: notif.readAt?.toISOString() ?? null,
        },
      }),
    );
  }

  return nodes;
}
