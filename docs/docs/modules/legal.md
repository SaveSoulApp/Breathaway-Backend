---
sidebar_position: 17
---

# Legal Module

The `LegalModule` manages versioned legal policy documents, mandatory registration consent capture, post-update re-acceptance tracking, and immutable GDPR Article 7 audit trails.

---

## 📋 Purpose & Responsibilities

- **Versioned Policy Registry**: Stores immutable versions of platform legal documents (`TERMS_OF_SERVICE`, `PRIVACY_POLICY`, `CANCELLATION_POLICY`) with SHA-256 content hashes, optional Cloud Storage snapshot paths, effective dates, and `requiresReacceptance` flags.
- **Public Policy Discovery (`GET /api/v1/legal/documents`)**: Exposes the latest active and effective version of each legal document type for web and mobile onboarding flows.
- **Compliance Evaluation (`GET /api/v1/legal/status`)**: Determines whether an authenticated user has accepted all currently enforced mandatory versions (`isCompliant`, `pendingDocuments`) and surfaces future-dated revisions (`upcomingDocuments`) for advance notice.
- **Explicit Consent Recording (`POST /api/v1/legal/consents`)**: Appends immutable `UserLegalConsent` rows capturing client IP, User-Agent, platform, UTC timestamp, and exact `documentVersionId`.
- **Consent History (`GET /api/v1/legal/history`)**: Provides paginated chronological consent records for user transparency and GDPR Article 7 compliance.
- **Atomic Signup Integration**: Enforces mandatory acceptance of all required documents (`MANDATORY_SIGNUP_DOCUMENTS`) inside the registration database transaction (`AuthCredentialService`).
- **Administrative Publishing (`POST /api/v1/legal/admin/versions`)**: Protected by `AdminOidcAuthGuard`; supersedes older active versions when immediately effective and emits `LEGAL_POLICY_UPDATED_EVENT` when `requiresReacceptance` is `true`.

---

## 🏗 System Architecture & Consent Lifecycle

```mermaid
flowchart TD
    subgraph PublicAndAuth["Client & Auth Flows"]
        PUBLIC["GET /api/v1/legal/documents<br/>(@SkipClientIdentity)"]
        SIGNUP["POST /api/v1/auth/signup & /signin<br/>(acceptedTermsAndPolicies / acceptedLegalDocs)"]
        STATUS["GET /api/v1/legal/status<br/>(JwtAuthGuard)"]
        ACCEPT["POST /api/v1/legal/consents<br/>(Throttle: LEGAL_CONSENT_THROTTLE)"]
    end

    subgraph AdminAndEvents["Admin Publishing & Notification Pipeline"]
        ADMIN["POST /api/v1/legal/admin/versions<br/>(AdminOidcAuthGuard)"]
        BUS(("EventEmitter2<br/>LEGAL_POLICY_UPDATED_EVENT"))
        NOTIF["NotificationEventsListener<br/>(Push Notification Fan-Out)"]
    end

    subgraph CoreLegal["LegalModule (src/modules/legal/)"]
        CTRL["LegalController"]
        SVC["LegalService"]
        DB[("PostgreSQL (Cloud SQL)<br/>LegalDocumentVersion & UserLegalConsent")]
        AUDIT["AuditModule & Cloud Logging"]
        DSAR["DsarExportWorkerService<br/>(consents_and_preferences.json)"]
    end

    PUBLIC --> CTRL
    STATUS --> CTRL
    ACCEPT --> CTRL
    ADMIN --> CTRL
    CTRL --> SVC
    SIGNUP -->|"resolveAndRecordSignupConsents(tx)"| SVC

    SVC --> DB
    SVC --> AUDIT
    SVC -->|"if requiresReacceptance"| BUS
    BUS --> NOTIF
    DB --> DSAR
```

---

## 🔄 Sequence Workflows

### 1. Atomic Signup Consent Capture

During registration (`POST /api/v1/auth/signup` or first-time `/signin`), `AuthCredentialService` invokes `LegalService.resolveAndRecordSignupConsents()` inside the same Prisma `$transaction` that creates the `User`:

```mermaid
sequenceDiagram
    autonumber
    actor User as New Customer
    participant Auth as AuthService / AuthCredentialService
    participant Legal as LegalService
    participant DB as PostgreSQL ($transaction)

    User->>Auth: POST /api/v1/auth/signup<br/>{ acceptedTermsAndPolicies: true | acceptedLegalDocs: [...] }
    Auth->>DB: Begin $transaction
    Auth->>DB: tx.user.create(...)
    Auth->>Legal: resolveAndRecordSignupConsents(tx, userId, options, clientMetadata)

    alt acceptedLegalDocs[] provided
        Legal->>Legal: Verify all MANDATORY_SIGNUP_DOCUMENTS are present
        Legal->>DB: Lookup each LegalDocumentVersion by (type, version)
    else acceptedTermsAndPolicies === true
        Legal->>DB: Fetch latest active & effective version per mandatory type
    else Neither provided
        Legal-->>Auth: Throw 400 BadRequestException
    end

    loop Each resolved LegalDocumentVersion
        Legal->>DB: tx.userLegalConsent.create({ userId, documentVersionId,<br/>context: SIGNUP, ipAddress, userAgent, platform })
    end
    DB-->>Auth: Commit User + Legal Consents Atomically
```

### 2. Publishing a Material Policy Update & Re-Acceptance

```mermaid
sequenceDiagram
    autonumber
    actor Admin as GCP Administrator
    participant Ctrl as LegalController
    participant Legal as LegalService
    participant DB as PostgreSQL
    participant Bus as EventEmitter2
    participant Listener as NotificationEventsListener
    actor Client as Authenticated User

    Admin->>Ctrl: POST /api/v1/legal/admin/versions (Bearer OIDC)
    Ctrl->>Legal: publishVersion(dto)
    Legal->>DB: Verify (type, version) does not already exist
    Legal->>DB: $transaction: Supersede older active versions (if effectiveAt <= now)<br/>& create LegalDocumentVersion
    Legal->>Legal: Emit LEGAL_DOCUMENT_PUBLISHED audit log

    opt requiresReacceptance === true
        Legal->>Bus: emit(LEGAL_POLICY_UPDATED_EVENT, LegalPolicyUpdatedEvent)
        Bus->>Listener: handleLegalPolicyUpdated() logs & queues broadcast metadata
    end

    Note over Client,Legal: On next app bootstrap / login
    Client->>Ctrl: GET /api/v1/legal/status (Bearer JWT)
    Ctrl->>Legal: getUserComplianceStatus(userId)
    Legal-->>Client: { isCompliant: false, pendingDocuments: [...], upcomingDocuments: [...] }
    Client->>Ctrl: POST /api/v1/legal/consents { consents: [...] }
    Ctrl->>Legal: recordConsents(userId, dto, IN_APP_REACCEPTANCE)
    Legal-->>Client: 200 OK (UserLegalConsentResponseDto[])
```

---

## ⚙️ Managed Enums & Data Models

### 1. `LegalDocumentType`

Canonical document metadata is defined in `LEGAL_DOCUMENTS_METADATA` (`src/modules/legal/constants/legal-documents.constants.ts`):

| Enum Value            | Display Title                  | Mandatory at Signup | Default Web Path           |
| :-------------------- | :----------------------------- | :-----------------: | :------------------------- |
| `TERMS_OF_SERVICE`    | Terms and Conditions           |         Yes         | `/terms`                   |
| `PRIVACY_POLICY`      | Privacy Policy                 |         Yes         | `/privacy`                 |
| `CANCELLATION_POLICY` | Cancellation and Refund Policy |         Yes         | `/cancellation-and-refund` |

### 2. `LegalConsentContext`

- **`SIGNUP`**: Recorded automatically during initial account registration.
- **`SIGNIN_REACCEPTANCE`**: Recorded when re-accepting updated terms during sign-in.
- **`IN_APP_REACCEPTANCE`**: Recorded via `POST /api/v1/legal/consents` inside the app.

### 3. Core Database Tables

- **`LegalDocumentVersion`**: Tracks `type`, `version` (unique per type), `title`, `documentUrl`, `contentHash` (`@db.VarChar(64)` SHA-256 hex), optional `snapshotStoragePath`, `requiresReacceptance`, `changeSummary`, `publishedAt`, `effectiveAt`, `supersededAt`, and `isActive`.
- **`UserLegalConsent`**: Immutable append-only consent log referencing `userId` (`onDelete: Cascade`) and `documentVersionId` (`onDelete: Restrict`), storing `documentType`, `version`, `context`, `platform`, `ipAddress`, `userAgent`, and `acceptedAt`.

---

## 🗄 Archive Storage & Operational Runbook

PostgreSQL stores only document metadata, the canonical web `documentUrl`, the SHA-256 `contentHash`, and the `snapshotStoragePath` URI—not raw HTML/PDF bodies. Canonical document snapshots live in a dedicated immutable GCS bucket so audit verification can reproduce `contentHash` byte-for-byte without depending on live frontend bundle hashes.

### 1. Immutable GCS Archive Bucket (`terraform/modules/backend/storage.tf`)

- **Bucket Name**: `${var.project_id}-legal-archive` (e.g., `breathaway-legal-archive` in production, `breathaway-development-legal-archive` in dev).
- **Access Controls**: `uniform_bucket_level_access = true`, `public_access_prevention = "enforced"`, and no deletion lifecycle rule.
- **Retention Policy**: Configured via `legal_archive_retention_seconds` (defaults to `220752000` seconds / 7 years) and `legal_archive_lock_retention` (defaults to `false`; locking is irreversible in GCP). When `legal_archive_retention_seconds` is `0`, the bucket falls back to object `versioning` because GCS disallows combining a bucket retention policy with object versioning.

### 2. Pre-Production Baseline Setup (`v1.0.0`)

`prisma/seed.ts` (`seedLegalDocuments`) ships with placeholder empty-string SHA-256 digests (`e3b0c44...`) and `upsert` `update: {}`. Before launching production:

1. Apply Terraform (`terraform/environments/prod`) to provision `breathaway-legal-archive`.
2. Export each finalized policy (`TERMS_OF_SERVICE`, `PRIVACY_POLICY`, `CANCELLATION_POLICY`) as a canonical static artifact (`.pdf` recommended, or standalone `.html`/`.md`).
3. Upload each `v1.0.0` snapshot and print its `seed.ts` snippet using `scripts/utils/publish-legal-doc.mjs`:
   ```bash
   node scripts/utils/publish-legal-doc.mjs \
     --type TERMS_OF_SERVICE \
     --version 1.0.0 \
     --file ./terms-v1.0.0.pdf \
     --bucket breathaway-legal-archive \
     --upload \
     --seed-snippet
   ```
4. Update `prisma/seed.ts` with the real `contentHash`, `snapshotStoragePath`, and a fixed `effectiveAt` timestamp, then run `pnpm run seed:prod`.
   - If the database already holds placeholder `1.0.0` rows and **no real users have consented**, replace those rows before launch. Once any user has consented (`UserLegalConsent`), **never** mutate `contentHash` in place—publish a new version instead.

### 3. Post-Launch Version Publishing

Whenever a legal document changes after launch:

1. Deploy the updated web page at `documentUrl` and upload + publish the new snapshot:
   ```bash
   ADMIN_OIDC_TOKEN="<google-oidc-id-token>" node scripts/utils/publish-legal-doc.mjs \
     --type PRIVACY_POLICY \
     --version 1.1.0 \
     --file ./privacy-v1.1.0.pdf \
     --bucket breathaway-legal-archive \
     --summary "Updated data retention and analytics disclosures." \
     --requires-reacceptance \
     --upload \
     --publish \
     --api-url https://api.breathaway.app
   ```
2. The script enforces write-once GCS uploads (`ifGenerationMatch: 0`) so existing versions cannot be overwritten, and calls `POST /api/v1/legal/admin/versions` with a Google OIDC ID token matching `GCP_ADMIN_OIDC_AUDIENCE` for an authorized GCP admin (`AdminOidcAuthGuard`).
3. **Future-dated `effectiveAt`**: Publishing with `effectiveAt > now` keeps the prior version active until `effectiveAt` arrives (`getActiveDocuments()` and `getUserComplianceStatus()` filter `effectiveAt <= now` ordered by `effectiveAt DESC`), and surfaces the upcoming revision in `GET /api/v1/legal/status` (`upcomingDocuments`). Only immediately effective releases (`effectiveAt <= now`) flip prior rows to `isActive: false` at publish time.

---

## 📡 API Endpoints

Route Prefix: `/api/v1/legal`

| Endpoint                       | Method | Auth / Guards                                        | Description                                                                |
| :----------------------------- | :----: | :--------------------------------------------------- | :------------------------------------------------------------------------- |
| `/api/v1/legal/documents`      | `GET`  | Public (`@SkipClientIdentity()`)                     | Lists the latest active & effective version per `LegalDocumentType`.       |
| `/api/v1/legal/status`         | `GET`  | `JwtAuthGuard`                                       | Returns `isCompliant`, `pendingDocuments`, and `upcomingDocuments`.        |
| `/api/v1/legal/consents`       | `POST` | `JwtAuthGuard` + `@Throttle(LEGAL_CONSENT_THROTTLE)` | Records explicit consent for one or more document versions (HTTP `200`).   |
| `/api/v1/legal/history`        | `GET`  | `JwtAuthGuard`                                       | Paginated consent acceptance history (`?page`, `?limit`, `?documentType`). |
| `/api/v1/legal/admin/versions` | `POST` | `AdminOidcAuthGuard` + `@RequireAdminTotp('action')` (`@SkipClientIdentity()`) | Publishes a new legal document version (HTTP `201`). |

---

## 🛠 File & Class Definitions

- **`LegalController` (`src/modules/legal/legal.controller.ts`)**: Exposes public, authenticated user, and OIDC-protected admin legal endpoints.
- **`LegalService` (`src/modules/legal/legal.service.ts`)**: Implements version resolution, compliance evaluation, atomic signup consent persistence, consent recording, and policy publication.
- **`LegalPolicyUpdatedEvent` (`src/modules/legal/events/legal-policy-updated.event.ts`)**: Emitted when a published document requires user re-acceptance.
- **`src/modules/legal/constants/legal-documents.constants.ts`**: Defines `LEGAL_DOCUMENTS_METADATA` and `MANDATORY_SIGNUP_DOCUMENTS`.
- **`src/modules/legal/constants/legal-throttle.constants.ts`**: Defines `LEGAL_CONSENT_THROTTLE` rate limits for consent submissions.
- **`scripts/utils/publish-legal-doc.mjs`**: CLI helper that computes SHA-256 digests, uploads write-once snapshots to GCS, generates `prisma/seed.ts` snippets, and publishes versions to `POST /api/v1/legal/admin/versions`.
