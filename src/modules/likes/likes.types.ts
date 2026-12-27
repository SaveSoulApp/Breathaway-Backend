import { IdentityType, IntentType, LikeStatus, Prisma } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';

/** Encrypted public value fields projected from Identity for zero-query decryption. */
export interface RawLikeIdentityCrypto {
  publicValueCiphertext?: Uint8Array;
  publicValueIv?: Uint8Array;
  publicValueTag?: Uint8Array;
  publicValueWrappedKey?: Uint8Array;
  publicValueKeyId?: string;
}

/** Minimal targetIdentity shape returned by like queries (with optional inline crypto). */
export type RawLikeIdentity = RawLikeIdentityCrypto & {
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
      publicValueCiphertext: true,
      publicValueIv: true,
      publicValueTag: true,
      publicValueWrappedKey: true,
      publicValueKeyId: true,
    },
  },
} as const;

/**
 * Builds a fresh Prisma `where` fragment admitting only likes that have not yet
 * expired against the current evaluation timestamp (`now`), preventing stale startup
 * timestamps on long-lived Cloud Run containers.
 *
 * Two categories of active likes exist:
 *  - Permanent likes: `expiresAt IS NULL` — valid indefinitely.
 *  - Time-limited likes: `expiresAt > now` — still within their window.
 */
export function buildActiveLikeFilter(
  now: Date = DateUtil.now(),
): Prisma.LikeWhereInput {
  return {
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}
