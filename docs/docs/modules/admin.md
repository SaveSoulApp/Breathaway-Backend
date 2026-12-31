---
sidebar_position: 21
---

# Admin & Admin Security Modules

The `AdminModule` and global `AdminSecurityModule` handle privileged administrative operations across the platform, including user moderation, decrypted user directory search, manual credit ledger adjustments, subscription plan catalog management, payment gateway routing switches, multi-channel notifications, and per-admin TOTP step-up governance.

All administrative routes are protected by **Google OpenID Connect (OIDC)** and **dynamic Google Cloud IAM authorization**, layered with **per-admin RFC 6238 TOTP & short-lived step-up session verification (`@RequireAdminTotp`)** on sensitive PII reads and high-blast-radius mutations.

---

## 📋 Purpose & Responsibilities

- **Tiered Step-Up Security (`@RequireAdminTotp`)**: Separates low-risk executive reads (Tier 1 OIDC-only) from sensitive PII/transaction queries (Tier 2 15-minute step-up session) and destructive, financial, or client-reaching mutations (Tier 3 single-use per-action TOTP).
- **Zero-Trust Administrative Security**: Authenticates individual engineers using Google accounts (`adminEmail`, `adminSub`) and verifies authorization against the live GCP project IAM policy plus `AdminUser.isActive`.
- **Auditable User Moderation**: Cascading soft-deletion of user accounts, auth credentials, and active device push tokens with full audit attribution.
- **Manual Credit Adjustments**: Grants or debits user credit balances with cryptographically signed and auditable ledger entries.
- **Subscription & Payment Governance**: Controls localized plan pricing and gateway routing kill-switches behind explicit TOTP confirmation.
- **Immutable Audit Logging**: Enriches all administrative and security management events with `adminEmail`, `adminSub`, and `adminEmailHash` for streaming into Google Cloud Logging and BigQuery.

---

## 🔐 Security Architecture: Google OIDC + GCP IAM

Administrative routes are secured by `AdminOidcAuthGuard` (`src/modules/admin/guards/admin-oidc-auth.guard.ts`).

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Engineer / Admin<br/>(@gmail.com or @company.com)
    participant CLI as gcloud CLI / Postman / Swagger
    participant App as NestJS Backend (Cloud Run)
    participant Guard as AdminOidcAuthGuard
    participant GoogleJWKS as Google OAuth JWKS
    participant Redis as Memorystore (Redis)
    participant GCPIAM as GCP Cloud Resource Manager API
    participant Logger as Cloud Logging / BigQuery

    Admin->>CLI: gcloud auth login
    Admin->>CLI: export TOKEN=$(gcloud auth print-identity-token)
    CLI->>App: HTTP Request (Authorization: Bearer <TOKEN>)
    App->>Guard: canActivate(context)

    Guard->>GoogleJWKS: 1. Cryptographically verify signature & claims (Local/Cached)
    alt Invalid Signature / Expired / Unverified Email
        Guard-->>CLI: 401 Unauthorized
    end

    alt Redis Cache Hit
        Guard->>Redis: GET admin:iam:authorized_emails:{projectId}
        Redis-->>Guard: Return authorized emails JSON
    else Redis Cache Miss / Degradation
        Guard->>GCPIAM: 2. POST /v1/projects/{projectId}:getIamPolicy (Singleflight)
        GCPIAM-->>Guard: Return project IAM bindings (roles/owner, orgAdmin)
        Guard->>Redis: SETEX admin:iam:authorized_emails:{projectId} (300 ± 30s Jittered TTL)
        Guard->>Guard: Update in-memory fallback cache
    end

    alt Caller Not in Project IAM Policy
        Guard-->>CLI: 403 Forbidden (Caller lacks admin permissions)
    else Caller Authorized
        Guard->>App: 3. Set CLS context (adminEmail, adminSub, adminEmailHash)
        Guard->>Logger: 4. Structured log (adminEmail, route, method)
        App->>App: Execute administrative action
        App->>Logger: 5. Emit domain audit event with adminEmail
        App-->>CLI: 200 OK / 204 No Content
    end
```

### 1. Two-Tier Verification

1. **Tier 1 (Authentication via Google JWKS)**:
   - Validates the token's cryptographic signature against Google's public JWKS certificates (`https://www.googleapis.com/oauth2/v3/certs`).
   - Ensures `iss` is `accounts.google.com` and `email_verified` is `true`.
   - Accepts tokens targeted strictly to configured `GCP_ADMIN_OIDC_AUDIENCE` (comma-separated Web OAuth Client IDs; fails closed if unset, ignores `REPLACE_WITH_*` placeholders, and rejects end-user OAuth client IDs). Does **not** fall back to `GCP_OIDC_AUDIENCE` or shared `gcloud` CLI client IDs (`32555940559.apps.googleusercontent.com`).
2. **Tier 2 (Authorization via GCP IAM & Distributed Caching)**:
   - **Distributed Redis Cache**: Queries `admin:iam:authorized_emails:{projectId}` in Redis. If found, caller email is checked directly without hitting GCP APIs.
   - **Jittered Expiry (Stampede Prevention)**: When populating Redis, writes with a randomized jittered TTL ($300 \pm 30$ seconds, between 270s and 330s) to prevent concurrent Cloud Run instances from simultaneously expiring and stampeding the GCP Cloud Resource Manager IAM API quota.
   - **Singleflight Promise Deduplication**: If multiple concurrent requests hit the same instance on a cache miss, only one request fetches the IAM policy while all others await the same promise.
   - **Degraded In-Memory Fallback**: If Redis is unconfigured or experiences a transient outage, the guard falls back seamlessly to process-local in-memory caching.
   - On cache miss, queries the GCP Cloud Resource Manager API (`POST https://cloudresourcemanager.googleapis.com/v1/projects/{projectId}:getIamPolicy`).
3. **Tier 3 (Optional Per-Route Step-Up via `@RequireAdminTotp`)**:
   - After OIDC and GCP IAM succeed (and `payload.sub` is validated), `AdminOidcAuthGuard` resolves `@RequireAdminTotp(mode)` metadata via `Reflector` and delegates to `AdminTotpService`:
   - **No `@RequireAdminTotp` (Tier 1)**: Verifies `AdminUser.isActive !== false` (if provisioned) and allows read-only analytics/catalog requests without TOTP.
   - **`@RequireAdminTotp('session')` (Tier 2)**: Accepts either a 15-minute `x-admin-stepup-token` stored in Redis (bound to `adminSub` and `totpEnrolledAt`) or a fresh `x-admin-totp` code. Used for PII directory search (`AdminUsersController`), `TransactionsController`, `PaymentsAdminController`, and `GET /admin/security/admins`.
   - **`@RequireAdminTotp('action')` (Tier 3)**: Requires a fresh single-use 6-digit TOTP (or 8-character backup code) in `x-admin-totp` on that request. Enforced atomically via `totpLastUsedTimeStep` replay protection and 5-attempt / 15-minute lockout (`totpLockedUntil`).

---

## 🔐 Admin Security & TOTP Module (`AdminSecurityModule`)

Registered as a `@Global()` NestJS module (`src/modules/admin/security/admin-security.module.ts`) so every controller decorated with `@UseGuards(AdminOidcAuthGuard)` enforces `@RequireAdminTotp` deterministically without circular module dependencies.

### Database Models (`AdminUser` & `AdminTotpBackupCode`)

- **`AdminUser`**: Tracks provisioned `@breathaway.app` administrators (`email`, immutable `adminSub` bound on first OIDC login, `displayName`, `isActive` immediate kill-switch), TOTP enrollment state (`totpEnabled`, `totpSecretEncrypted` using `IdentityCryptoService.encryptText` with `CRYPTO_AAD.ADMIN_TOTP_SECRET`, `totpEnrolledAt`), replay protection (`totpLastUsedTimeStep`, `totpLastUsedAt`), and lockout state (`totpFailedAttempts`, `totpLockedUntil`).
- **`AdminTotpBackupCode`**: Stores 8 single-use recovery codes per enrolled admin as HMAC-SHA256 `Bytes` digests (`IKeyManager.computeHash`), with `usedAt` marked atomically on consumption.

### `/api/v1/admin/security` Endpoints

| Endpoint                                              |  Method  | Protection                     | Purpose                                                                                                  |
| :---------------------------------------------------- | :------: | :----------------------------- | :------------------------------------------------------------------------------------------------------- |
| `/api/v1/admin/security/me`                           |  `GET`   | Base OIDC                      | Current admin's `AdminUser`, TOTP, backup code count, and step-up status.                                |
| `/api/v1/admin/security/totp/enroll/start`            |  `POST`  | Base OIDC                      | Generates a 160-bit Base32 secret (stored encrypted in Redis, 10m TTL) and `otpauth://` URI.             |
| `/api/v1/admin/security/totp/enroll/confirm`          |  `POST`  | Base OIDC                      | Verifies initial 6-digit code atomically (`totpEnabled: false` CAS) and returns 8 one-time backup codes. |
| `/api/v1/admin/security/step-up`                      |  `POST`  | Base OIDC                      | Verifies TOTP/backup code and mints a 15-minute Redis-backed `stepUpToken`.                              |
| `/api/v1/admin/security/step-up`                      | `DELETE` | Base OIDC                      | Revokes an active step-up session token immediately.                                                     |
| `/api/v1/admin/security/totp/backup-codes/regenerate` |  `POST`  | `@RequireAdminTotp('action')`  | Rotates and returns 8 fresh recovery codes (invalidates prior codes).                                    |
| `/api/v1/admin/security/admins`                       |  `GET`   | `@RequireAdminTotp('session')` | Lists all `AdminUser` records and TOTP enrollment/last-used metadata.                                    |
| `/api/v1/admin/security/admins`                       |  `POST`  | `@RequireAdminTotp('action')`  | Pre-provisions an administrator email (`adminSub` bound on first login).                                 |
| `/api/v1/admin/security/admins/:id/status`            | `PATCH`  | `@RequireAdminTotp('action')`  | Enables or disables an administrator (blocks self-deactivation).                                         |
| `/api/v1/admin/security/admins/:id/totp/reset`        |  `POST`  | `@RequireAdminTotp('action')`  | Clears encrypted TOTP secret, disables TOTP, and deletes backup codes.                                   |

### Endpoint Security Tiers

- **Tier 1 (OIDC only):** `ReportsController` (`/api/v1/reports/*`), `GET /api/v1/admin/subscriptions/plans`, `GET .../prices/history`, `GET /api/v1/admin/payments/routes*`, `GET /api/v1/admin/status/*/templates*`, `GET /api/v1/admin/security/me`, enrollment & step-up creation.
- **Tier 2 (`@RequireAdminTotp('session')`):** `AdminUsersController` (`POST /api/v1/admin/users/search`), `TransactionsController` (`GET /api/v1/admin/transactions*`), `PaymentsAdminController` reads (`GET /api/v1/admin/payments/orders/:orderId/timeline`, `GET /api/v1/admin/payments/disputes`), and `GET /api/v1/admin/security/admins`.
- **Tier 3 (`@RequireAdminTotp('action')`):** `SubscriptionsAdminController` mutations, `PaymentRoutesAdminController` human mutations (`create`, `update`, `toggle`, `reorder`, `delete`), `PaymentsAdminController` overrides (`POST /api/v1/admin/payments/disputes/:disputeId/resolve`, `POST /api/v1/admin/payments/disputes/:disputeId/lift-hold`), `NotificationsAdminController` (`POST /notifications/send`), `StatusController` live verification sends (`whatsapp/verify`, `email/verify`), `AdminController` (`DELETE /users/:userId`, `POST /credits/grant`, `POST /credits/consume`), `LegalController` (`POST /legal/admin/versions`), `InstagramController` (`GET /instagram/refresh-env-token`), and `AdminSecurityController` mutations.

---

## ⚖️ Customer Flow vs. Admin OIDC Flow

| Aspect                     | Customer / Mobile User Flow                               | Administrative OIDC Flow                                                          |
| :------------------------- | :-------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| **Authentication Source**  | Firebase Auth (Phone OTP, Apple, Google)                  | Google Accounts (`@gmail.com` or `@mycompany.com`)                                |
| **Token Issued By**        | BreathAway Backend (Custom JWT Access/Refresh)            | Google Accounts (`accounts.google.com` OIDC token)                                |
| **Token Lifetime**         | 60 minutes (Access) / 14 days (Refresh Token)             | 1 hour (Google standard OIDC token)                                               |
| **Client Ingress Headers** | `x-api-key`, `x-client-id`, `x-user-agent`, `x-device-id` | `@SkipClientIdentity()` applied (No client headers required)                      |
| **Authorization Source**   | PostgreSQL database (`User`, `UserRole`)                  | GCP Project IAM Policy (`roles/owner`, `roles/resourcemanager.organizationAdmin`) |
| **Revocation**             | Deleting session from DB / token rotation                 | Removing user from GCP Project IAM in GCP Console                                 |
| **Audit Actor**            | Internal User ULID (`sub`)                                | Verified Google email (`adminEmail: "engineer@company.com"`)                      |
| **Audit Log Target**       | Application database & standard access logs               | GCP Cloud Logging & BigQuery Log Sink                                             |

---

## 🔍 Audit Logging & BigQuery Integration

### Why Plaintext Email in Audit Logs?

For internal administrative operations, logging the plaintext email (`adminEmail`) is standard practice across cloud providers (including Google's own Cloud Audit Logs):

- **Compliance & Non-Repudiation (SOC 2, ISO 27001, PCI-DSS)**: Audit trails must unambiguously answer _who_ performed privileged mutations.
- **Incident Response Speed**: On-call engineers can immediately identify the acting administrator without offline rainbow table lookups.
- **Low Entropy of Emails**: Raw SHA-256 hashes of known team emails can be easily inverted using rainbow tables, offering a false sense of security.
- **Access Protection**: Cloud Logging and BigQuery are strictly protected by GCP IAM (`roles/logging.viewer`, `roles/bigquery.dataViewer`).

### CLS Context Propagation

`AdminOidcAuthGuard` injects identity claims into Continuation-Local Storage (`nestjs-cls`):

- `adminEmail`: The authenticated administrator's email.
- `adminSub`: Google's immutable user ID.
- `adminEmailHash`: SHA-256 hash of the email.

Any service extending `BaseService` (`src/core/base/base.service.ts`) automatically captures these CLS values when calling `this.emitAuditLog(...)`, ensuring all downstream Pub/Sub and BigQuery audit events carry the administrator's identity.

---

## 💻 Developer & Operator Runbook

### Obtaining an Admin Token

Mint a Google OIDC ID token whose `aud` claim matches the configured `GCP_ADMIN_OIDC_AUDIENCE` (via the admin portal Google Sign-In flow or an authorized OAuth client).

> [!NOTE]
> Default `gcloud auth print-identity-token` tokens (without `--audiences`) carry the shared Google Cloud SDK client ID (`32555940559.apps.googleusercontent.com`), which `AdminOidcAuthGuard` intentionally rejects.

### Using Swagger UI

1. Navigate to `/api/admin` in your browser.
2. Click **Authorize** at the top right.
3. Paste the token into the **`gcp-oidc (http, Bearer)`** input field.
4. Execute operations interactively.

### GCP Project Configuration Requirements

1. **Enable Cloud Resource Manager API**:
   ```bash
   gcloud services enable cloudresourcemanager.googleapis.com --project=breathaway-development
   ```
2. **Grant IAM Permissions to Backend Service Account**:
   ```bash
   gcloud projects add-iam-policy-binding breathaway-development \
     --member="serviceAccount:backend-service@breathaway-development.iam.gserviceaccount.com" \
     --role="roles/browser"
   ```
3. **Localhost Development**:
   Run `gcloud auth application-default login` on your workstation so your local backend process inherits credentials to query Cloud Resource Manager.

---

## 🗑️ Admin Account Deletion & Session Teardown Lifecycle {#admin-account-deletion}

When an administrator deletes an account (e.g. for trust & safety violations, fraud, offensive content, or customer support escalations), the platform invokes:

- **Endpoint**: `DELETE /api/v1/admin/users/:userId`
- **HTTP Status**: `204 No Content`
- **Security Guard**: `AdminOidcAuthGuard` (Requires Google OIDC identity token with `roles/owner` or `roles/resourcemanager.organizationAdmin` in GCP project IAM)
- **Request Body**: `DeleteAccountRequestDto` (`{ reason: string }`)

### User-Initiated Deletion vs. Admin-Initiated Deletion

| Dimension              | User-Initiated (`DELETE /api/v1/auth/me`)       | Admin-Initiated (`DELETE /api/v1/admin/users/:userId`)             |
| :--------------------- | :---------------------------------------------- | :----------------------------------------------------------------- |
| **Legal Basis**        | GDPR Article 17 ("Right to be Forgotten")       | Platform Safety, Terms of Service Enforcement, Fraud Prevention    |
| **User Record**        | Hard-deleted from PostgreSQL (`tx.user.delete`) | Soft-deleted (`deletedAt: now`) for audit logs & analytics         |
| **Audit Requirement**  | Minimal (PII erased)                            | Immutable audit log with acting administrator email (`adminEmail`) |
| **Session Revocation** | Synchronous Redis + PostgreSQL session wipe     | Synchronous Redis + PostgreSQL session wipe                        |
| **Social State**       | Matches dissolved, likes voided                 | Matches dissolved, likes voided                                    |

### Atomic 10-Step Operational Teardown

To eliminate auth bypass windows and phantom matches while preserving administrative metrics, `AdminService.deleteAccount` executes an atomic 10-step transaction followed by synchronous Redis session revocation:

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Administrator
    participant Controller as AdminController
    participant Service as AdminService
    participant Prisma as PostgreSQL ($transaction)
    participant Redis as Redis (JwtAuthCacheService)
    participant Events as EventEmitter2 (USER_DELETED_EVENT)
    participant Supabase as Supabase (ChatsService)

    Admin->>Controller: DELETE /api/v1/admin/users/:userId { reason }
    Controller->>Service: deleteAccount(userId, reason)
    Service->>Prisma: 1. Fetch user, identities, authCredentials

    rect rgb(240, 248, 255)
    note right of Service: Atomic PostgreSQL Transaction
    Service->>Prisma: 2. Soft-delete User (deletedAt = now)
    Service->>Prisma: 3. Detach Identities to ghost state (userId = null, isVerified = false, deletedAt = now)
    Service->>Prisma: 4. Soft-delete AuthCredentials (deletedAt = now)
    Service->>Prisma: 5. Revoke UserSessions (revokedAt = now)
    Service->>Prisma: 6. Deactivate Devices (isActive = false)
    Service->>Prisma: 7. Dissolve Matches & Void Counterpart Likes (status = VOIDED)
    Service->>Prisma: 8. Void Outbound Likes (status = DELETED, deletedAt = now)
    Service->>Prisma: 9. Void Inbound Pending Likes (status = VOIDED)
    Service->>Prisma: 10. Detach & Hash Blocks and Transactions
    end

    Service->>Redis: 11. Synchronous revokeUser(userId) — clears active cache & blacklists tokens
    Service->>Events: 12. Emit USER_DELETED_EVENT
    Events->>Supabase: 13. Purge ChatRoom and Message records
    Service->>Service: 14. Emit AuditActionType.ADMIN_ACCOUNT_DELETED
    Service-->>Controller: void
    Controller-->>Admin: 204 No Content
```

### Key Safety Guarantees

1. **Zero Auth Window**: Synchronously invalidates Redis active token cache via `jwtAuthCacheService.revokeUser(targetUserId)`. In-flight requests presenting active access tokens fail immediately at `jwt.strategy.ts` without waiting for token expiry.
2. **Refresh Token Termination**: Marks all PostgreSQL `UserSession` records as `revokedAt: now`, preventing token rotation and re-issuance.
3. **No Phantom Matches**: Existing `Match` rows are deleted and counterpart likes updated to `VOIDED`. Matched counterpart users no longer see an unresponsive or crashing profile.
4. **Credit Protection for Senders**: Pending inbound likes targeting the deleted user's identities are immediately marked `VOIDED`, releasing held resources.
5. **Ghost Identity Recycling**: Sets `userId = null` and `isVerified = false` on identities, allowing phone numbers to be reclaimed cleanly by legitimate new users in the future without unique constraint collisions.
6. **Block Anti-Evasion**: Stamps `blockedPhoneHash = primaryPhoneHash` on blocks so if the abusive phone number ever returns, previous user blocks against them are preserved.

---

## 🧪 Non-Production Database Truncation (`POST /api/v1/admin/database/truncate`)

For resetting staging and development environments cleanly between integration or load test runs, `AdminController` exposes a strictly gated truncation endpoint:

- **Guards**: `@UseGuards(AdminOidcAuthGuard)` + `@NonProductionOnly()` (`NonProductionGuard` returns `404 NotFoundException` whenever `NODE_ENV === 'production'` or `DEPLOYMENT_ENV === 'production'`).
- **Swagger Exclusion**: Decorated with `@ApiExcludeEndpoint()` and stripped from the OpenAPI admin document in `swagger.config.ts`.
- **Confirmation Safety**: Requires `TruncateDatabaseRequestDto` with exact `confirmation: "CONFIRM_TRUNCATE"` (plus optional `reason`).
- **Scope**: Truncates transactional tables (`AuthCredential`, `Block`, `ChatRoom`, `ConsentLedger`, `CreditLedger`, `Device`, `DsarExport`, `Identity`, `Like`, `Match`, `Message`, `Notification`, `NotificationPreference`, `PaymentOrder`, `SubscriptionEvent`, `Transaction`, `User`, `UserLegalConsent`, `UserProfile`, `UserSession`, `UserSubscription`, `WhatsAppDeliveryTracker`) while preserving catalog/seed data (`SubscriptionPlan`, `LegalDocumentVersion`, `PaymentGatewayRoute`).

---

## 🛠 File & Class Definitions

### Guards & Decorators

- **`AdminOidcAuthGuard` (`src/modules/admin/guards/admin-oidc-auth.guard.ts`)**: Primary guard enforcing Google OIDC verification, `payload.sub` validation, dynamic GCP IAM authorization, `AdminUser.isActive` checks, and `@RequireAdminTotp` step-up delegation (fails closed if `Reflector` or `AdminTotpService` is unavailable).
- **`AdminBasicAuthGuard` (`src/modules/admin/guards/admin-basic-auth.guard.ts`)**: Deprecated backward-compatible adapter extending `AdminOidcAuthGuard`.
- **`@RequireAdminTotp(mode)` (`src/common/decorators/require-admin-totp.decorator.ts`)**: Method/class metadata + Swagger header decorator enforcing `'action'` (fresh single-use TOTP) or `'session'` (15-minute step-up session or TOTP).
- **`@CurrentAdminEmail()` / `@CurrentAdminSub()`**: Extract the authenticated admin's email and immutable Google OIDC `sub` from `request.adminUser`.

### Controllers Protected by Admin OIDC (+ `@RequireAdminTotp` Tiers)

- **`AdminSecurityController` (`src/modules/admin/security/admin-security.controller.ts`)**: Self-service TOTP enrollment, step-up session creation/revocation, backup code rotation, and `AdminUser` management (`/api/v1/admin/security/*`).
- **`AdminUsersController` (`src/modules/admin/users/admin-users.controller.ts`)**: Tier 2 (`'session'`) decrypted user directory search (`POST /api/v1/admin/users/search`).
- **`AdminController` (`src/modules/admin/admin.controller.ts`)**: Tier 3 (`'action'`) user account deletion and manual credit grants/debits, plus non-production developer utilities (`/api/v1/admin/dev-login`, `/api/v1/admin/database/truncate`).
- **`SubscriptionsAdminController` (`src/modules/admin/subscriptions/subscriptions-admin.controller.ts`)**: Tier 1 catalog/history reads and Tier 3 (`'action'`) plan/geo-pricing/promotion mutations (`/api/v1/admin/subscriptions/*`). Enforces `@CurrentAdminEmail()` with CLS fallback for immutable audit attribution. See the [Subscription Plans & Pricing Admin Guide](./subscription-plans-admin.md).
- **`PaymentRoutesAdminController` (`src/modules/payments/payment-routes-admin.controller.ts`)**: Tier 1 route reads and Tier 3 (`'action'`) human gateway routing/circuit-breaker mutations (`/api/v1/admin/payments/routes/*`).
- **`PaymentsAdminController` (`src/modules/payments/payments-admin.controller.ts`)**: Tier 2 (`'session'`) investigation reads (`GET /api/v1/admin/payments/orders/:orderId/timeline`, `GET /api/v1/admin/payments/disputes`) and Tier 3 (`'action'`) operational overrides (`POST .../disputes/:disputeId/resolve`, `POST .../disputes/:disputeId/lift-hold`). See the [Payments, Refunds & Chargebacks Admin Guide](../admin/payments.md).
- **`SocialIdentitiesController` (`src/modules/social-identities/social-identities.controller.ts`)**: Social identity verification (`/api/v1/social-identities/*`).
- **`StatusController` (`src/modules/admin/status/status.controller.ts`)**: Tier 1 template discovery and Tier 3 (`'action'`) live Email/WhatsApp verification dispatches (`/api/v1/admin/status/*`).
- **`TransactionsController` (`src/modules/transactions/transactions.controller.ts`)**: Tier 2 (`'session'`) platform-wide ledger read surface (`/api/v1/admin/transactions/*`).
- **`InstagramController` (`src/modules/instagram/instagram.controller.ts`)**: User token refresh and Tier 3 (`'action'`) system Secret Manager token refresh (`/api/v1/instagram/*`).
- **`NotificationsAdminController` (`src/modules/notifications/notifications-admin.controller.ts`)**: Tier 3 (`'action'`) multi-channel administrative dispatch (`/api/v1/notifications/send`).
- **`ReportsController` (`src/modules/reports/reports.controller.ts`)**: Tier 1 executive dashboard KPIs, demographics, financial metrics, and trends (`/api/v1/reports/*`).
- **`LegalController` (`src/modules/legal/legal.controller.ts`)** (`POST /api/v1/legal/admin/versions`): Tier 3 (`'action'`) publishing of new versioned legal documents.

### Services

- **`AdminService` (`src/modules/admin/admin.service.ts`)**: Core administrative business logic (cascading soft-deletions, device deactivations).
- **`AdminTotpService` (`src/modules/admin/security/admin-totp.service.ts`)**: RFC 6238 TOTP enrollment, atomic single-use verification (`totpLastUsedTimeStep`), 5-strike lockout, backup codes, and step-up enforcement.
- **`AdminStepUpStoreService` (`src/modules/admin/security/admin-step-up-store.service.ts`)**: Redis-backed ephemeral storage (fail-closed in production) for pending enrollments and 15-minute step-up sessions.
- **`AdminSecurityService` (`src/modules/admin/security/admin-security.service.ts`)**: `AdminUser` directory management, provisioning, status toggles, and TOTP resets with `emitAuditLog` emission (`ADMIN_USER_PROVISIONED`, `ADMIN_USER_STATUS_UPDATED`, `ADMIN_TOTP_RESET`, `ADMIN_TOTP_ENROLLED`, `ADMIN_TOTP_BACKUP_CODES_REGENERATED`).
