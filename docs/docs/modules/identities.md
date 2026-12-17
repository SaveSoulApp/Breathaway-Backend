---
sidebar_position: 10
---

# Identities Module

The `IdentitiesModule` handles the storage, lookups, and cryptographic protection of sensitive user identifiers.

---

## 📋 Purpose & Responsibilities

- **Envelope Encryption**: Performs local AES-256-GCM encryption on values, wrapping the encryption key with Google Cloud KMS.
- **Hashed Lookup**: Maintains deterministic SHA-256 hashes of sensitive columns (e.g. `publicValueHash`), allowing unique search operations in the database without decrypting columns.
- **Identity Types Management**: Supports multiple identity types and tracks verification states.

---

## ⚙️ Managed Enums

### IdentityType

Defines the channel categories for a user identity link:

- **`PHONE`**: User mobile phone number. Requires OTP validation.
- **`EMAIL`**: User email address.
- **`INSTAGRAM`**: Instagram social identifier.
- **`LINKEDIN`**: LinkedIn profile link identifier.
- **`TWITTER`**: Twitter profile handle link identifier.
- **`OTHER`**: Generic fallback category for custom integrations.

---

## 🗄 Cryptographic Schema Layout

The database records for `Identity` utilize the following secure columns:

```
Identity
├── id (ULID)
├── type (IdentityType enum)
├── publicValueHash (Bytes @db.ByteA — 32-byte deterministic HMAC-SHA-256 digest, indexed)
├── publicValueCiphertext (Bytes @db.ByteA — AES-256-GCM encrypted payload)
├── publicValueIv (Bytes @db.ByteA — 12-byte random IV)
├── publicValueTag (Bytes @db.ByteA — 16-byte GCM authentication tag)
├── publicValueWrappedKey (Bytes @db.ByteA — ephemeral DEK wrapped via GCP KMS)
├── publicValueKeyId (String — reference to the KMS key version)
├── platformIdHash (Bytes? @db.ByteA — optional 32-byte HMAC of immutable social platform ID)
├── platformIdCiphertext / Iv / Tag / WrappedKey (Bytes? @db.ByteA)
├── platformIdKeyId (String?)
├── userId (String?, Foreign Key mapping user)
├── isVerified (Boolean)
└── verifiedAt (DateTime, Optional)
```

### Encryption and Search Process

1. **Write Flow**:
   - The user inputs their phone number (`+123456789`).
   - `IdentityCryptoService` computes a 32-byte binary HMAC-SHA-256 digest (`publicValueHash` as `Uint8Array` / `Bytes`) using the server HMAC key.
   - An ephemeral 256-bit AES-GCM Data Encryption Key (DEK) encrypts the value and is wrapped by GCP KMS; ciphertext, 12-byte IV, 16-byte auth tag, and wrapped DEK are persisted directly as raw `BYTEA` binary columns.
2. **Search Flow**:
   - To look up an identity without decrypting rows, the service computes `computeHash("+123456789")` as a 32-byte `Uint8Array`.
   - Query: `prisma.identity.findUnique({ where: { type_publicValueHash: { type, publicValueHash } } })`.
   - If found, the raw `BYTEA` envelope columns are unwrapped via KMS and decrypted in-memory.

### 🔐 Compact Field-Level Envelope Encryption

In addition to multi-column entity encryption for `Identity`, `IdentityCryptoService` provides serialized, single-column envelope encryption for sensitive annotations and metadata across the platform (such as `Like.label`):

- **`encryptText(text: string): Promise<string>`**:
  Generates an ephemeral AES-256 data key, wraps it via GCP Cloud KMS, encrypts the plaintext using AES-256-GCM, and formats the output into a single string:
  ```text
  enc:v1:<keyId>:<ivBase64>:<tagBase64>:<wrappedKeyBase64>:<ciphertextBase64>
  ```
- **`decryptText(value?: string | null): Promise<string | null>`**:
  Strictly validates the `enc:v1:` prefix, unwraps the ephemeral key using KMS, verifies the authentication tag, and decrypts the ciphertext. Rejects unencrypted data with a warning to ensure zero plaintext leakage.
- **`isEncryptedText(value?: string | null): boolean`**:
  Validates if a value conforms to the canonical `enc:v1:` encryption format.

---

## 🧠 Business Logic & Core Concepts

### 1. Atomic Identity Claiming

During OAuth or OTP flows, if an identity exists and is unowned (`userId = null`), `claimOrCreateIdentity` updates it to belong to the authenticated user rather than creating a duplicate row. This seamlessly resolves pre-existing "Ghost Identities" created by the Likes system.

### 2. Soft Deletion Hash Mangling

If the service discovers a duplicate, unverified identity during an update operation, it soft-deletes the duplicate but also mangles its hash (e.g., appending `-del-ID` to the `publicValueHash`). This guarantees that the soft-deleted row won't cause unique constraint collisions if the same value is inserted or queried in the future.

### 3. Asynchronous Match Triggers

After successfully claiming an identity, the service does not resolve matches synchronously. Instead, it acts as a fire-and-forget publisher, emitting `IDENTITY_CLAIMED` to Pub/Sub. This prevents heavy match-resolution logic from delaying the user's HTTP response.

### 4. Pending Handle State Management (Redis)

To ensure that the user claiming an Instagram handle is the exact person messaging from that handle on Instagram:

- **`setPendingInstagramHandle(userId, handle)`**: When the user enters their Instagram handle during onboarding, it is cached in Redis under `pending_ig_handle:<userId>` with a TTL aligned with the OTP expiration window.
- **`getPendingInstagramHandle(userId)`**: During webhook processing, `IdentityWorkflowsService` retrieves this value and compares it against the sender's actual Instagram handle returned by the Meta Graph API.
- **`clearPendingInstagramHandle(userId)`**: Automatically deleted upon successful identity verification or upon handle mismatch, guaranteeing stale intents do not persist.

### 5. Identity Deletion & Ghost Lifecycle (Why We Never Hard-Delete)

When an authenticated user deletes or unlinks an identity (`DELETE /api/v1/identities/:id`), the backend does **not** execute a physical database row deletion. Instead, `IdentitiesService.delete()` (`src/modules/identities/identities.service.ts`) performs a soft-deletion and customer detachment:

```typescript
await this.prisma.identity.update({
  where: { id },
  data: {
    deletedAt: DateUtil.now(),
    userId: null,
    isVerified: false,
    verifiedAt: null,
  },
});
```

#### Why We Detach Rather Than Hard-Delete

1. **Pre-Registration & Ghost Identity Architecture**:
   In Breathaway, users can send likes toward phone numbers or Instagram handles _before_ the target recipient has registered. These exist as unowned "ghost identities" (`userId = null`). When a registered user unlinks an identity, that record simply transitions back to an unowned ghost identity awaiting potential future claim.
2. **Financial Ledger & Cascade Destruction Prevention**:
   The Prisma schema defines a cascading foreign key from `Like` to `Identity`:
   ```prisma
   targetIdentity Identity @relation(fields: [targetIdentityId], references: [id], onDelete: Cascade)
   ```
   If an `Identity` row were hard-deleted from PostgreSQL (`prisma.identity.delete`), the database engine would immediately cascade-delete every `Like` targeting that identity. This would permanently destroy:
   - Senders' paid credit spending histories and credit transaction ledgers.
   - Match records referencing counterpart likes (`likeOneId` and `likeTwoId`).
   - Abuse reporting and audit trail histories.
3. **Deterministic Hash Uniqueness (`@@unique([type, publicValueHash])`)**:
   PostgreSQL enforces composite unique constraints across the table without a `deletedAt` discriminator. If an identity were hard-deleted and later re-created, cryptographic tracking and continuous envelope integrity across past interactions would be disrupted. Preserving the row in a detached state allows seamless re-claiming.

#### What Data Is Preserved and Why

| Preserved Field                                                 | Rationale                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`publicValueHash`**                                           | Retains the deterministic SHA-256 index so incoming likes or contact scans can resolve to this identity row without exposing or needing owner status.                                                                                                                                                                                                                                                   |
| **`publicValueCiphertext`, `Iv`, `Tag`, `WrappedKey`, `KeyId`** | Preserves KMS-backed cryptographic envelope integrity without leaving orphaned ciphertext or dangling keys in Cloud KMS.                                                                                                                                                                                                                                                                                |
| **`platformId` & `platformIdHash`**                             | Handles can change, but platform IDs are immutable. On Instagram, a user might change their username from `@username_old` to `@username_new`. Meta's numeric platform ID (`platformId`) never changes. Keeping `platformIdHash` (guarded by `@@unique([type, platformIdHash])`) ensures that if the user reconnects under a new handle, the backend identifies it as the same physical social identity. |

#### Why Verification State Is Cleared (`isVerified: false`, `verifiedAt: null`)

When an identity's `userId` is set to `null`, **no user owns the identity**:

- Leaving `isVerified: true` would introduce stale and invalid state — an unowned ghost identity cannot be verified.
- When an unowned identity is later claimed by a new user (or re-claimed by the previous owner, e.g. after a carrier phone number re-assignment), the claimant **must** pass fresh OTP or OAuth verification before the identity can be used for active matching.

#### How to Reclaim Back

When a user adds or links an identity that already exists in the unowned ghost state:

1. **Detection**:
   During `create()` or `claimOrCreateIdentity()`, the service hashes the incoming handle and platform ID and searches `Identity` for a matching `type` and `publicValueHash` or `platformIdHash`.
2. **Ownership Check (`checkAndLogReassignment`)**:
   - **Direct `POST /api/v1/identities` (`create()`)**: Unverified identity creation **never** reassigns an identity owned by *any* existing user (`existing.userId !== null`, even if unverified) — it throws `IdentityAlreadyExistsException` to prevent unverified account/identity hijacking. Only detached ghost identities (`userId === null`) can be claimed in `create()`.
   - **Verified Claim (`claimOrCreateIdentity()` after OTP / OAuth proof)**: If owned by a different user with `isVerified: true` (`isActivelyOwned`), throws `IdentityAlreadyClaimedException`. If detached (`userId: null`), owned by the caller, or unverified (`isVerified: false`), permits verified claiming.
   - **Re-Verification on Mutation (`update()`)**: Any update to `publicValue` or `platformId` via `PATCH /api/v1/identities/:id` forcibly clears `isVerified: false` and `verifiedAt: null` so an already-verified identity cannot be mutated to an unverified value without fresh proof.
   - **Lookup Throttling**: `POST /api/v1/identities/lookup` enforces `AUTH_STRICT_THROTTLE` (`1/1s`, `3/10s`, `5/60s`) to prevent automated enumeration.

3. **Reclaim Execution**:
   The existing row is claimed and reactivated in-place:
   ```typescript
   await tx.identity.update({
     where: { id: existing.id },
     data: {
       userId: newUserId,
       deletedAt: null,
       isVerified: isOAuthVerified ? true : false,
       verifiedAt: isOAuthVerified ? DateUtil.now() : null,
       ...publicValueData,
       ...platformIdData,
     },
   });
   ```
4. **Activation & Match Resolution**:
   - Once reclaimed and verified, any historical or pending inbound likes pointing to this identity automatically link to the newly associated user.
   - The service publishes `IDENTITY_CLAIMED` to Pub/Sub to trigger asynchronous match resolution against pending likes.

---

## 📧 Verification Policies & Sub-Modules

### Deferred Instagram Ownership Validation & `IDENTITY_ALREADY_VERIFIED`

- **Single Verified Identity Guard**: When a user already has a verified identity of a given type (e.g. a verified Instagram handle) or attempts to verify an already-verified record, `IdentitiesService` throws `IdentityAlreadyVerifiedException` (`IDENTITY_ALREADY_VERIFIED`).
- **Deferred Instagram Ownership Check**: For Instagram handle onboarding, cross-account ownership conflicts are deferred until the user completes the out-of-band Instagram DM OTP verification flow in `IdentityWorkflowsService`, preventing handle-existence enumeration during unverified input.

### Email Verification Sub-Module (`EmailIdentitiesModule`)

To prevent controller and service bloat on the root `Identities` domain, email-specific verification logic (in-house OTP generation, atomic Redis Lua rate limiting, cascading email failover via `FailoverEmailAdapter`, and verification) is encapsulated within a dedicated sub-module: `src/modules/identities/email/`.

- **Route Prefix**: `/api/v1/identities/email`
- **Key Capabilities**: Multi-email management without duplicate Firebase Auth records, atomic multi-tier rate limiting via Redis Lua scripting (user + email cooldowns & hourly caps), brute-force burning, constant-time hash comparison, and decoupled notification dispatch via `EMAIL_VERIFICATION_REQUESTED_EVENT`.
- **Dedicated Documentation**: See [Email Identities Module](./email-identities.md) for the complete architecture overview, threat model, endpoint specifications, and interactive Mermaid sequence diagrams.
