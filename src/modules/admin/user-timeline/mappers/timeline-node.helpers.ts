import { SortOrder } from '@common/enums';
import { internalAmountToMajorDecimal } from '@modules/payments/utils/currency-units.utils';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';

export interface CreateTimelineNodeInput {
  id: string;
  occurredAt: Date;
  category: TimelineCategory;
  eventType: TimelineEventType;
  actorType: TimelineActorType;
  source: TimelineSource;
  title: string;
  summary: string;
  resourceType?: string | null;
  resourceId?: string | null;
  correlationId?: string | null;
  metadata?: Record<string, unknown> | null;
  children?: TimelineNode[];
}

/**
 * Creates a normalized `TimelineNode` with safe default arrays and nullable fields.
 */
export function createTimelineNode(
  input: CreateTimelineNodeInput,
): TimelineNode {
  return {
    id: input.id,
    occurredAt: input.occurredAt,
    category: input.category,
    eventType: input.eventType,
    actorType: input.actorType,
    source: input.source,
    title: input.title,
    summary: input.summary,
    resourceType: input.resourceType ?? null,
    resourceId: input.resourceId ?? null,
    correlationId: input.correlationId ?? null,
    metadata: input.metadata ?? null,
    children: input.children ?? [],
    matchedFields: [],
    matchedChildIds: [],
  };
}

/**
 * Formats an internal integer amount (`price * 100`) into a display string like `INR 299.00`.
 */
export function formatMinorCurrency(
  internalAmount: number | null | undefined,
  currency?: string | null,
): string {
  if (internalAmount === null || internalAmount === undefined) {
    return 'N/A';
  }
  const code = (currency ?? 'USD').toUpperCase();
  const major = internalAmountToMajorDecimal(internalAmount, code);
  return `${code} ${major}`;
}

/**
 * Checks whether a timestamp falls within optional inclusive `[from, to]` bounds.
 */
export function isWithinDateBounds(
  timestamp: Date,
  from?: Date,
  to?: Date,
): boolean {
  const ms = timestamp.getTime();
  if (from && ms < from.getTime()) {
    return false;
  }
  if (to && ms > to.getTime()) {
    return false;
  }
  return true;
}

/**
 * Sorts timeline nodes deterministically by `(occurredAt, id)`.
 */
export function sortTimelineNodes(
  nodes: TimelineNode[],
  sortOrder: SortOrder,
): TimelineNode[] {
  const dir = sortOrder === SortOrder.ASC ? 1 : -1;
  return [...nodes].sort((a, b) => {
    const diff = a.occurredAt.getTime() - b.occurredAt.getTime();
    if (diff !== 0) {
      return diff * dir;
    }
    return a.id.localeCompare(b.id) * dir;
  });
}

/**
 * Filters a parent lifecycle node and its `children[]` against optional `[from, to]`
 * date bounds without dropping parents whose child activity occurred inside the window.
 */
export function applyDateBoundsToLifecycleNode(
  node: TimelineNode,
  from?: Date,
  to?: Date,
): TimelineNode | null {
  if (!from && !to) {
    return node;
  }

  const parentMatches = isWithinDateBounds(node.occurredAt, from, to);
  const matchingChildren = node.children.filter((child) =>
    isWithinDateBounds(child.occurredAt, from, to),
  );

  if (!parentMatches && matchingChildren.length === 0) {
    return null;
  }

  if (parentMatches) {
    return {
      ...node,
      children: matchingChildren,
    };
  }

  // Parent originated before `from`, but child events occurred inside [from, to].
  const latestChildDate = matchingChildren.reduce(
    (latest, c) =>
      c.occurredAt.getTime() > latest.getTime() ? c.occurredAt : latest,
    matchingChildren[0].occurredAt,
  );

  return {
    ...node,
    occurredAt: latestChildDate,
    children: matchingChildren,
  };
}

/**
 * Evaluates case-insensitive keyword/ID matching on a timeline node and its children,
 * returning a cloned node populated with `matchedFields` and `matchedChildIds`.
 */
export function filterNodeBySearch(
  node: TimelineNode,
  searchLower: string,
): TimelineNode | null {
  const matchedFields = collectMatchedFields(node, searchLower);
  const matchedChildIds: string[] = [];

  const updatedChildren = node.children.map((child) => {
    const childFields = collectMatchedFields(child, searchLower);
    if (childFields.length > 0) {
      matchedChildIds.push(child.id);
      return {
        ...child,
        matchedFields: childFields,
        matchedChildIds: [],
      };
    }
    return {
      ...child,
      matchedFields: [],
      matchedChildIds: [],
    };
  });

  if (matchedFields.length === 0 && matchedChildIds.length === 0) {
    return null;
  }

  return {
    ...node,
    matchedFields,
    matchedChildIds,
    children: updatedChildren,
  };
}

function collectMatchedFields(
  node: TimelineNode,
  searchLower: string,
): string[] {
  const matches: string[] = [];
  if (node.title.toLowerCase().includes(searchLower)) {
    matches.push('title');
  }
  if (node.summary.toLowerCase().includes(searchLower)) {
    matches.push('summary');
  }
  if (node.eventType.toLowerCase().includes(searchLower)) {
    matches.push('eventType');
  }
  if (node.resourceId && node.resourceId.toLowerCase().includes(searchLower)) {
    matches.push('resourceId');
  }
  if (
    node.correlationId &&
    node.correlationId.toLowerCase().includes(searchLower)
  ) {
    matches.push('correlationId');
  }
  if (node.metadata) {
    collectMetadataMatches(node.metadata, 'metadata', searchLower, matches);
  }
  return matches;
}

function collectMetadataMatches(
  value: unknown,
  path: string,
  searchLower: string,
  matches: string[],
): void {
  if (value === null || value === undefined) {
    return;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    if (String(value).toLowerCase().includes(searchLower)) {
      matches.push(path);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectMetadataMatches(item, `${path}[${index}]`, searchLower, matches);
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(
      value as Record<string, unknown>,
    )) {
      collectMetadataMatches(nested, `${path}.${key}`, searchLower, matches);
    }
  }
}
