---
sidebar_position: 16
---

# Blocks Module

The `BlocksModule` manages user-to-user blocking relationships, enforcing safety boundaries and restricting interactions across all modules.

---

## 📋 Purpose & System Role

This module acts as the system-wide safety filter. It maintains the database of user blocks and coordinates with the matching, liking, searching, and messaging modules to block all communication between restricted accounts.

---

## 🧠 Business Logic & Core Concepts

### 1. Self-Block Prevention

The `create` method strictly validates that `blockerUserId !== blockedUserId`. This prevents malicious or accidental API calls from bricking a user's own account.

### 2. Reactivation over Duplication

If a user blocks someone, unblocks them, and then decides to block them again, the service does not create a duplicate row. Instead, it finds the soft-deleted block record, sets `deletedAt` back to `null`, and resets `createdAt` to the current timestamp. This keeps the database normalized and prevents duplicate pair clutter while maintaining an accurate "new" block date for sorting.

### 3. Bidirectional Mutual Exclusivity

The internal `isBlocked` guard method is exposed to other modules (like Liking and Matching). It runs a highly optimized `OR` query to check if _either_ user blocked the other. If an active block exists in any direction, interactions are halted.

### 4. Cross-Module Interaction Filtering

The module acts as a gatekeeper across the platform. Whenever a query is run or an action is initiated, other modules consult the `BlocksService` to filter results:

- **Search & Discovery / Matching**: Blocked users are hidden from match queries (`MatchesService` excludes `MatchStatus.BLOCKED` and `getBlockedPartnerIds()`) and blocked from acknowledging or unmatching.
- **Likes**: Users cannot send likes to users who have blocked them, or whom they have blocked (`LikesService.create()` throws `LikeBlockedException` / `403`, and `canCreate()` returns `false`).
- **Notifications**: `NotificationEventsListener` suppresses anonymous WhatsApp like alerts if an active block exists between sender and target user.
- **Chats & Supabase Realtime**: Both NestJS (`ChatsService`) and Supabase PostgreSQL RLS (`can_access_chat_room()`) block room listing, message reads, read receipts, message deletions, and key unwrapping whenever an active block exists.

### 5. Atomic Match Transition on Block (`MatchStatus.BLOCKED`)

When User A blocks User B (either creating a new block or reactivating a soft-deleted block), `BlocksService.create()` executes inside a Prisma `$transaction` that atomically locates any existing `Match` between the two users and updates `Match.status` to `MatchStatus.BLOCKED`, immediately severing match visibility and Supabase chat access.

### 6. Soft-Delete Auditing (Unblocking Lifecycle)

When a user decides to unblock another profile, the block record is not permanently deleted from the database. Instead:

- **Logical Soft-Delete**: The record's `deletedAt` field is set to the current timestamp.
- **Moderation History**: Soft-deleting block records preserves a full audit trail of blocking activities, which is critical for support teams to analyze harassment patterns or report loops.
- **Access Restored**: An unblocked user immediately regains normal platform visibility, allowing them to appear in search pools and send likes again.

### 7. Account Deletion & Anti-Evasion Protection

To prevent malicious actors from circumventing blocks by deleting their account and recreating a new profile with the same phone number:

- **Keyed HMAC-SHA-256 Storage**: When User A blocks User B, `BlocksService.create` looks up User B's primary phone credential and persists its keyed HMAC-SHA-256 hash in `blockedPhoneHash`.
- **Nullable Blocked User on Deletion**: When User B deletes their account, the foreign key `blockedUserId` is set to `null` (`onDelete: SetNull`), but the block record and `blockedPhoneHash` remain preserved.
- **Automatic Re-Linking on Re-Registration**: When that phone number is re-registered on the platform, `AuthCredentialService.createUserWithCredential` checks for unattached blocks matching `blockedPhoneHash` and automatically sets `blockedUserId = newUser.id`. The block is re-established seamlessly with zero leak of moderation metadata.
