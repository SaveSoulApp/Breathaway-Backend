---
sidebar_position: 21
---

# Transactions Module

The `TransactionsModule` owns the gateway-agnostic canonical ledger of every inbound monetary event across all payment providers (RevenueCat, Razorpay, Cashfree, Decentro), enforcing webhook idempotency, PII sanitization, and GDPR-compliant anonymized retention.

---

## 📋 Purpose & Responsibilities

- **Canonical Purchase Reference**: Every `Transaction` ULID serves as the `referenceId` written into `CreditLedgerEntry` when credits are granted.
- **Webhook Idempotency Guard**: Enforces a database unique constraint on `(gateway, gatewayTransactionId)` so redelivered payment webhooks surface as Prisma `P2002` instead of granting duplicate credits.
- **Unresolved Purchase Retention**: Allows `userId` to be `null` when a gateway webhook arrives before or without a resolved local user, retaining `gatewayUserId` for manual or asynchronous reconciliation rather than silently dropping revenue events.
- **Recursive PII Sanitization**: Strips contact fields (`email`, `phone`, `phone_number`, `display_name`, `contact`, `subscriber_attributes`) from `rawPayload` at every object nesting depth before persisting diagnostics.
- **GDPR Article 17(3)(b) Anonymized Retention**: Stamps `userPhoneHash` (32-byte `Bytes @db.ByteA` HMAC-SHA-256) at transaction creation time and retains financial records anonymously (`userId = null`) upon account deletion.
- **Admin Audit Surface**: Exposes read-only, OIDC-protected endpoints (`/api/v1/admin/transactions`) for cross-user financial querying and inspection.

---

## 🔄 Transaction Recording & Idempotency Flow

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Webhook Handler / PaymentsService / SubscriptionsService
    participant TxSvc as TransactionsService
    participant Crypto as CryptoUtils
    participant DB as PostgreSQL (Prisma)
    participant Audit as AuditModule

    Caller->>TxSvc: findByGatewayTransaction(gateway, gatewayTransactionId, tx?)
    alt Transaction already exists
        TxSvc-->>Caller: Existing Transaction (skip credit grant)
    else Not recorded yet
        Caller->>TxSvc: record(RecordTransactionRequestDto, tx)
        TxSvc->>Crypto: Parse userPhoneHash (fromHex32) or lookup AuthCredential.valueHash
        TxSvc->>TxSvc: sanitizePayload(rawPayload) [Strip PII keys recursively]
        TxSvc->>DB: tx.transaction.create(...)

        alt Prisma P2002 (Concurrent Duplicate)
            DB-->>TxSvc: P2002 Unique Constraint Violation
            TxSvc-->>Caller: Re-throw P2002 (caller aborts duplicate grant)
        else Created Successfully
            opt transaction.userId !== null
                TxSvc->>Audit: emitAuditLog(PURCHASE_TRIGGERED)
            end
            TxSvc-->>Caller: Persisted Transaction
        end
    end
```

---

## 🗄️ Data Model & Key Fields

| Column                 | Type                     | Purpose                                                                                                |
| :--------------------- | :----------------------- | :----------------------------------------------------------------------------------------------------- |
| `id`                   | `String` (ULID)          | Internal canonical transaction ID referenced by `CreditLedgerEntry.referenceId`.                       |
| `userId`               | `String?`                | Nullable FK (`onDelete: SetNull`) enabling unresolved webhooks and post-deletion audit retention.      |
| `userPhoneHash`        | `Bytes? @db.ByteA`       | 32-byte HMAC-SHA-256 digest of the user's phone credential for anonymized dispute reconciliation.      |
| `gateway`              | `PaymentGateway`         | Originating payment provider (`REVENUECAT`, `RAZORPAY`, `CASHFREE`, `DECENTRO`).                       |
| `gatewayTransactionId` | `String`                 | Gateway-assigned transaction ID; paired with `gateway` in `@@unique([gateway, gatewayTransactionId])`. |
| `gatewayEventId`       | `String?`                | Diagnostic event ID (not used for deduplication because retries reuse event IDs).                      |
| `gatewayUserId`        | `String?`                | Raw user handle reported by the gateway before internal account resolution.                            |
| `type` / `status`      | Enums                    | `TransactionType` (`PURCHASE`, etc.) and `TransactionStatus` (`COMPLETED`, etc.).                      |
| `environment`          | `TransactionEnvironment` | `SANDBOX` or `PRODUCTION` — allows filtering test store activity from live revenue.                    |
| `channel`              | `TransactionChannel?`    | Originating client channel (`IOS`, `ANDROID`, `WEB`) for direct financial reporting splits.            |
| `amount` / `currency`  | `Decimal?` / `String?`   | Monetary amount (mapped to `number` in DTOs) and ISO-4217 currency code.                               |
| `rawPayload`           | `Json?`                  | PII-scrubbed diagnostic payload (`sanitizePayload`); excluded from `TransactionResponseDto`.           |

---

## 📡 Administrative API Endpoints

All endpoints in [`TransactionsController`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/transactions.controller.ts) sit under `/api/v1/admin/transactions`, bypass mobile client headers via `@SkipClientIdentity()`, and require Google Cloud OIDC Bearer authentication via `AdminOidcAuthGuard`.

> [!NOTE]
> There are no client-facing write endpoints on `/transactions`. Rows are written exclusively inside backend webhook handlers and payment/subscription fulfillment transactions.

### 1. List Transactions (`GET /api/v1/admin/transactions`)

Returns a paginated, filtered list of transactions across all accounts (`PaginatedTransactionResponseDto`).

- **Query Filters (`TransactionQueryRequestDto`)**:
  - **Pagination & Sorting**: `page` (default `1`), `limit` (1–100, default `20`), `sortBy` (`TransactionSortBy`, default `occurredAt`), `sortOrder` (`ASC` | `DESC`, default `DESC`).
  - **Exact Filters (combined with `AND`)**: `userId`, `gateway`, `type`, `status`, `environment`, `channel`, `productId`.
  - **Date Range**: `occurredFrom`, `occurredTo` (ISO-8601; date-only `occurredTo` strings expand to `23:59:59.999Z` UTC).
  - **Search**: `search` performs a case-insensitive partial match on `gatewayTransactionId`.

### 2. Get Single Transaction (`GET /api/v1/admin/transactions/:id`)

Fetches a single transaction by ULID (`TransactionResponseDto`). Throws `TransactionNotFoundException` (`404`) if no matching row exists.

---

## 🛠 File & Class Definitions

- **[TransactionsController](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/transactions.controller.ts)**: Read-only admin API (`/api/v1/admin/transactions`) secured by `AdminOidcAuthGuard`.
- **[TransactionsService](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/transactions.service.ts)**: Implements `record`, `findByGatewayTransaction`, `attachRawPayload`, `findAll`, `findOne`, and recursive `sanitizePayload`.
- **[RecordTransactionRequestDto](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/dto/request/record-transaction.request.dto.ts)** / **[TransactionQueryRequestDto](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/dto/request/transaction-query.request.dto.ts)**: Internal recording and admin query contracts.
- **[TransactionResponseDto](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/transactions/dto/response/transaction.response.dto.ts)**: Publicly serialized response model (deliberately omits `rawPayload` and `userPhoneHash`).
