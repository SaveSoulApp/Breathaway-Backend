import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';

/**
 * Internal mutable timeline node built by domain mappers before filtering,
 * search highlighting, sorting, and DTO serialization.
 */
export interface TimelineNode {
  id: string;
  occurredAt: Date;
  category: TimelineCategory;
  eventType: TimelineEventType;
  actorType: TimelineActorType;
  source: TimelineSource;
  title: string;
  summary: string;
  resourceType: string | null;
  resourceId: string | null;
  correlationId: string | null;
  metadata: Record<string, unknown> | null;
  children: TimelineNode[];
  matchedFields: string[];
  matchedChildIds: string[];
}

/**
 * Normalized BigQuery audit log row parsed for deterministic Source-of-Truth resolution.
 */
export interface ParsedBigQueryAuditRow {
  messageId: string;
  publishTime: Date;
  occurredAt: Date;
  actionType: string;
  userId: string;
  resourceId: string | null;
  actorType: string | null;
  actorId: string | null;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
}
