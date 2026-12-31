---
sidebar_position: 21
---

# Transactions Module

The `TransactionsModule` owns the gateway-agnostic canonical ledger of every inbound monetary event across all payment providers (RevenueCat, Razorpay, Cashfree, Stripe, Decentro), enforcing webhook idempotency, PII sanitization, and GDPR-compliant anonymized retention.

---

## 📋 Purpose & Responsibilities

- **Canonical Financial Reference**: Every `Transaction` ULID serves as the `referenceId` written into `CreditLedger` when credits are granted (`PURCHASE`) or clawed back (`REFUND`, `CHARGEBACK`).
- **Webhook Idempotency Guard**: Enforces a database unique constraint on `(gateway, gatewayTransactionId, type)` (`@@unique([gateway, gatewayTransactionId, type])`) so redelivered payment, refund, and chargeback webhooks surface as Prisma `P2002` instead of granting or deducting duplicate credits — while allowing a single gateway payment ID to carry distinct `PURCHASE` and `CHARGEBACK` rows.
- **Gateway Payment Lookup Helpers**: Exposes lightweight `findOrderIdByGatewayPayment(...)` (for pre-lock lookups without redundant relation joins), `findOrderByGatewayPayment(...)`, and `sanitizePayloadForStorage(...)` for `PaymentLifecycleService` and `PaymentRefund`/`PaymentDispute` archival.
- **Unresolved Purchase Retention**: Allows `userId` to be `null` when a gateway webhook arrives before or without a resolved local user, retaining `gatewayUserId` for manual or asynchronous reconciliation rather than silently dropping revenue events.
- **Recursive PII Sanitization**: Strips contact, dispute-evidence, and payment-instrument PII keys (`email`, `customer_email`, `customer_email_address`, `customer_name`, `billing_details`, `billing_address`, `shipping_details`, `shipping_address`, `evidence`, `customer_purchase_ip`, `customer_signature`, `customer_communication`, `access_activity_log`, `vpa`, `ip_address`, `holder_name`, `card_number`, `phone`, `phone_number`, `display_name`, `contact`, `subscriber_attributes`) from `rawPayload` at every object nesting depth before persisting diagnostics.
- **Single-Source Audit Ownership**: `TransactionsService.record()` emits `PURCHASE_TRIGGERED` for `PURCHASE` rows only; `REFUND` and `CHARGEBACK` audit emissions are owned exclusively by `PaymentLifecycleService` so every event carries full refund/dispute context without duplicates.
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

| Column                 | Type                          | Purpose                                                                                                                                                    |
| :--------------------- | :---------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | `String` (ULID)               | Internal canonical transaction ID referenced by `CreditLedgerEntry.referenceId`.                                                                           |
| `userId`               | `String?`                     | Nullable FK (`onDelete: SetNull`) enabling unresolved webhooks and post-deletion audit retention.                                                          |
| `userPhoneHash`        | `Bytes? @db.ByteA`            | 32-byte HMAC-SHA-256 digest of the user's phone credential for anonymized dispute reconciliation.                                                          |
| `gateway`              | `PaymentGateway`              | Originating payment provider (`REVENUECAT`, `RAZORPAY`, `CASHFREE`, `STRIPE`, `DECENTRO`, `EASEBUZZ`).                                                     |
| `gatewayTransactionId` | `String`                      | Gateway-assigned payment/refund ID; paired with `gateway` & `type` in `@@unique([gateway, gatewayTransactionId, type])`.                                   |
| `gatewayEventId`       | `String?`                     | Diagnostic event ID (not used for deduplication because retries reuse event IDs).                                                                          |
| `gatewayUserId`        | `String?`                     | Raw user handle reported by the gateway before internal account resolution.                                                                                |
| `type` / `status`      | Enums                         | `TransactionType` (`PURCHASE`, `REFUND`, `CHARGEBACK`) and `TransactionStatus` (`PENDING`, `COMPLETED`, `FAILED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK`). |
| `environment`          | `TransactionEnvironment`      | `SANDBOX` or `PRODUCTION` — allows filtering test store activity from live revenue.                                                                        |
| `channel`              | `TransactionChannel?`         | Originating client channel (`IOS`, `ANDROID`, `WEB`) for direct financial reporting splits.                                                                |
| `amount` / `currency`  | `Decimal(14, 3)?` / `String?` | Monetary amount (3-decimal safe for `KWD`/`BHD`/`OMR`/`JOD`/`TND`; mapped to `number` in DTOs) and ISO-4217 currency code.                                 |
| `rawPayload`           | `Json?`                       | PII-scrubbed diagnostic payload (`sanitizePayload`); excluded from `TransactionResponseDto`.                                                               |

---

## 📡 Administrative API Endpoints

All endpoints in `TransactionsController` (`src/modules/transactions/transactions.controller.ts`) sit under `/api/v1/admin/transactions`, bypass mobile client headers via `@SkipClientIdentity()`, and require Google Cloud OIDC Bearer authentication via `AdminOidcAuthGuard` plus Tier 2 step-up verification via `@RequireAdminTotp('session')` (`x-admin-stepup-token` or `x-admin-totp`).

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

- **`TransactionsController` (`src/modules/transactions/transactions.controller.ts`)**: Read-only admin API (`/api/v1/admin/transactions`) secured by `AdminOidcAuthGuard`.
- **`TransactionsService` (`src/modules/transactions/transactions.service.ts`)**: Implements `record`, `findByGatewayTransaction`, `attachRawPayload`, `findAll`, `findOne`, and recursive `sanitizePayload`.
- **`RecordTransactionRequestDto` (`src/modules/transactions/dto/request/record-transaction.request.dto.ts`)** / **`TransactionQueryRequestDto` (`src/modules/transactions/dto/request/transaction-query.request.dto.ts`)**: Internal recording and admin query contracts.
- **`TransactionResponseDto` (`src/modules/transactions/dto/response/transaction.response.dto.ts`)**: Publicly serialized response model (deliberately omits `rawPayload` and `userPhoneHash`).
