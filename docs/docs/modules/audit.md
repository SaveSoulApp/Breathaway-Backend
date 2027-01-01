---
sidebar_position: 22
---

# Audit Module

The `AuditModule` is an internal utility that captures application action histories and dispatches them to an asynchronous event log.

---

## 📋 Purpose & Responsibilities

- **System Action Tracking**: Captures security-sensitive changes (such as authentication events, database edits, and payments).
- **Asynchronous Audit Logging**: Listens for internal `audit.log` events via NestJS `EventEmitter` and forwards them to a GCP Pub/Sub audit topic.
- **Fail-Safe Integrity**: Processes logs in non-blocking try-catch wrappers, ensuring logging failures never disrupt normal application flows.

---

## 🧠 Business Logic & Core Concepts

### 1. Event Sinking (Decoupling)

The `AuditService` acts as a decoupled sink. It uses NestJS's `EventEmitter` to listen for internal `audit.log` application events. Feature modules emit events seamlessly without needing to know about Pub/Sub or the specific audit topic, keeping domain logic clean.

### 2. Non-Blocking Failures

If publishing the audit log to Pub/Sub fails, the service intentionally catches the error, logs it internally, and does _not_ throw. This guarantees that an audit log failure (e.g., a temporary GCP Pub/Sub outage) will never disrupt or roll back the originating business operation (like a successful payment or user block).

### 3. Payment, Refund & Chargeback Audit Ownership

To eliminate duplicate or misleading audit records:

- **`TransactionsService.record()`** emits `PURCHASE_TRIGGERED` solely for `PURCHASE` transactions.
- **`PaymentLifecycleService`** is the single owner for post-capture payment audit events: `PAYMENT_REFUNDED`, `PAYMENT_INQUIRY_OPENED`, `PAYMENT_INQUIRY_CLOSED`, `PAYMENT_DISPUTED` (formal chargebacks only, never out-of-order `WON`), `PAYMENT_DISPUTE_RESOLVED`, `LIKE_VOIDED` (for both the disputing user and affected counterpart), `LIKE_RESTORED`, `MATCH_UNMATCHED`, `MATCH_RESTORED`, `USER_MODERATION_UPDATED` (dispute account hold / automatic restore), `ADMIN_DISPUTE_RESOLVED`, and `ADMIN_DISPUTE_HOLD_LIFTED`.
- **`CreditsService`** emits `CREDITS_REVOKED` and `CREDITS_RESTORED` (plus corresponding `LOG_EVENT` entries) inside its ledger methods.
- For database-guaranteed append-only durability on web payments, pair Pub/Sub audit logs with `PaymentOrderEvent` (`onDelete: Restrict`, `actorType`: `WEBHOOK` | `SYSTEM` | `ADMIN`).

---

## 🛠 File & Class Definitions

### Service

- **`AuditService` (`src/modules/audit/audit.service.ts`)**: Contains the subscriber logic mapping internal events to Pub/Sub messages.
- Does not expose HTTP controllers.
