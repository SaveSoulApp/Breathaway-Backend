---
sidebar_position: 15
---

# Preferences Module

The `PreferencesModule` manages user-specific notification preferences, allowing users to opt in or out of communication channels.

---

## 📋 Purpose & Responsibilities

- **Channel Opt-In/Opt-Out (`GET /` and `PATCH /`)**: Exposes API endpoints for users to manage their communication preferences across multiple channels.
- **GDPR Article 7 Consent Ledger (`GET /consents`)**: Persists an immutable, timestamped `ConsentLedger` log (`ConsentChannel`, `ConsentSource`) for every preference change and initial onboarding opt-in, exposed via paginated history queries.
- **Auditing Updates**: Emits a `PREFERENCES_UPDATED` audit log event containing metadata on the categories modified.
- **Fail-Safe Retrieval**: If no preferences record is found in the database for a user, the service returns all-channels-enabled system defaults to prevent a broken user experience.

---

## ⚙️ Managed Preferences & Channels

The module manages flags in the `NotificationPreference` table mapping the following channels:

| Parameter         | Type    | Default | Description                                               |
| :---------------- | :------ | :------ | :-------------------------------------------------------- |
| `pushEnabled`     | Boolean | `true`  | Allows FCM push notifications to registered device tokens |
| `whatsappEnabled` | Boolean | `true`  | Permits WhatsApp messaging for alerts or updates          |
| `smsEnabled`      | Boolean | `true`  | Enables fallback SMS notification alerts                  |
| `emailEnabled`    | Boolean | `true`  | Allows sending transaction details or system emails       |

---

## 🧠 Business Logic & Core Concepts

### 1. Safe Defaults & Lazy Initialization

To prevent breaking the UX if a preference row was not created during user onboarding, `getPreferences` operates with a fail-safe design. If no record is found, it silently returns an all-channels-enabled fallback (`DEFAULT_PREFERENCES`) instead of throwing an error.

### 2. Upsert Mutation & Immutable Consent Ledger

When a user updates their preferences via `updatePreferences`, the service executes a Prisma `$transaction`:

1. **Preference Upsert**: Creates or updates `NotificationPreference` (defaulting omitted channels to `true`).
2. **Consent Ledger Append**: Writes immutable `ConsentLedger` rows (`channel`, `consentGranted`, `source: PREFERENCES_UPDATE` | `ONBOARDING_DEFAULT`) for every modified channel (`PUSH`, `EMAIL`, `SMS`, `WHATSAPP`). Initial onboarding consent records are seeded atomically via `buildInitialConsentRecords()` (`src/common/utils/consent.utils.ts`) during user registration.
3. **Paginated History (`GET /api/v1/preferences/consents`)**: Queries `ConsentLedger` ordered newest-first with optional `?channel=` filtering (`ConsentLedgerQueryRequestDto` -> `PaginatedConsentLedgerResponseDto`), fulfilling GDPR Article 7 auditability.

---

## 🛠 File & Class Definitions

### Controller

- **[PreferencesController](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/preferences/preferences.controller.ts)**: Exposes endpoints to retrieve and partially update user notification settings.
  - Route Prefix: `/api/v1/preferences`

### Service

- **[PreferencesService](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/preferences/preferences.service.ts)**: Handles database reads, upsert updates to ensure a preference record is initialized if missing, and audit event logging.

---

## 🔄 Read & Update Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Mobile Client
    participant Controller as PreferencesController
    participant Service as PreferencesService
    participant Prisma as PrismaService

    Client ->> Controller: PATCH /api/v1/preferences (SMS: false)
    activate Controller
    Controller ->> Service: updatePreferences(userId, { smsEnabled: false })
    activate Service
    Service ->> Prisma: Upsert NotificationPreference record
    activate Prisma
    Prisma -->> Service: Updated Record
    deactivate Prisma
    Service -->> Controller: PreferencesResponseDto
    deactivate Service
    Controller -->> Client: 200 OK (PreferencesResponseDto)
    deactivate Controller
```
