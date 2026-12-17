import { IdentityType, IntentType, LikeStatus, Prisma } from '@prisma/client';

/** Minimal targetIdentity shape returned by like queries. */
export type RawLikeIdentity = {
  id: string;
  type: IdentityType;
};

/** Shape of a raw like row as returned from the DB (before publicValue is attached). */
export type RawLike = {
  id: string;
  intent: IntentType;
  status: LikeStatus;
  label: string | null;
  notifyRecipientAnonymously: boolean;
  senderMaskedHint: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  matchId?: string | null;
  matchAsLikeOne?: { id: string } | null;
  matchAsLikeTwo?: { id: string } | null;
  targetIdentity: RawLikeIdentity;
  senderUserId?: string;
};

/**
 * Extended shape returned by the create transaction — includes extra fields
 * needed for match resolution and audit logging that are not part of the standard
 * LIKE_SELECT used by read operations.
 */
export type CreateLikeResult = RawLike & {
  senderUserId: string;
  targetIdentityId: string;
  targetIdentity: RawLikeIdentity & {
    userId: string | null;
    isVerified: boolean;
  };
};

/** The Prisma select clause reused across all like queries. */
export const LIKE_SELECT = {
  id: true,
  intent: true,
  status: true,
  label: true,
  notifyRecipientAnonymously: true,
  senderMaskedHint: true,
  createdAt: true,
  expiresAt: true,
  matchAsLikeOne: { select: { id: true } },
  matchAsLikeTwo: { select: { id: true } },
  targetIdentity: {
    select: {
      id: true,
      type: true,
    },
  },
} as const;

/**
 * Reusable Prisma `where` fragment that admits only likes which have not yet
 * expired, regardless of whether they carry an explicit expiry date.
 *
 * Two categories of active likes exist:
 *  - Permanent likes: `expiresAt IS NULL` — valid indefinitely.
 *  - Time-limited likes: `expiresAt > now()` — still within their window.
 *
 * The `OR` is mandatory. A plain `expiresAt: { gt: now }` filter silently
 * excludes `NULL` rows in SQL (NULL > X is always UNKNOWN, not TRUE), which
 * would incorrectly block permanent likes from matching or being queried.
 *
 * Import and spread this into any Prisma `where` clause that operates on
 * "active" likes. Never inline the condition — define it here once.
 */
export const ACTIVE_LIKE_FILTER: Prisma.LikeWhereInput = {
  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
};
