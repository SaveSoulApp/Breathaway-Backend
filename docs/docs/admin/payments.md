---
sidebar_position: 2
title: Payments, Refunds & Chargebacks
description: Complete operational and engineering guide to web payment flows, order state transitions, refunds, chargeback/dispute handling, admin timeline inspection, and fraud evaluation.
---

# 💳 Payments, Refunds & Chargebacks Operations Guide

This guide explains how **BreathAway Web Payments** work end-to-end — written so **Finance Ops, Trust & Safety, Customer Support, and Engineers** share one exact mental model backed directly by production code (`PaymentsModule`, `CreditsModule`, `TransactionsModule`, and `WebhooksModule`).

> **Engineering Deep Dives:** For gateway adapter interfaces, routing invariants, and webhook signature guards, also see [Payments Module](../modules/payments.md) and [Web Payments Architecture](../architecture/payments.md).

---

## 1. 🛒 How Web Payments Occur

BreathAway uses a **"Dumb Web App" checkout model**: the browser never chooses the gateway, currency, or price. Every financial rule lives on the backend.

```mermaid
flowchart LR
    A["1. Checkout Start<br/>User picks a plan"] --> B["2. Order Created<br/>Backend freezes price & selects gateway<br/>Status: PENDING"]
    B --> C["3. User Pays<br/>Stripe / Razorpay / Cashfree"]
    C --> D["4a. Client Verify / 4b. Webhook / 4c. Reconciliation<br/>Status: PAID"]
    D --> E["5. Credits Granted<br/>CreditLedger +PURCHASE<br/>Timeline: PAYMENT_CAPTURED"]
    E --> F{"Post-Payment Event?"}
    F -->|"Merchant / Support Refund"| G["Refund Flow<br/>PARTIALLY_REFUNDED / REFUNDED<br/>Claws back remaining balance only"]
    F -->|"Customer Bank Chargeback"| H["Dispute Flow<br/>DISPUTED -> WON or LOST<br/>Claws back credits, voids shortfall likes & puts hold"]
```

### Supported Web Gateways & Currency Parity

| Gateway        | Primary Markets                                  | Currency Scaling & Guard                                                                                                                        | Typical Checkout UX                                     |
| :------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------ |
| **`RAZORPAY`** | India (`INR`) & 2-decimal cards/UPI              | Rejects 0- and 3-decimal currencies via `isCurrencySupportedByGateway`; integer smallest unit (`paise`)                                         | Razorpay Checkout SDK modal + client signature callback |
| **`CASHFREE`** | India (`INR`) cards/UPI/NetBanking               | Rejects 0- and 3-decimal currencies via `isCurrencySupportedByGateway`; major-unit decimal (`order_amount`)                                     | Cashfree PG v2 SDK session + return redirect            |
| **`STRIPE`**   | Global (`USD`, `EUR`, `INR`, `JPY`, `KWD`, etc.) | Shared `toGatewayUnitAmount` / `fromGatewayUnitAmount` handles 0-decimal (`JPY`/`KRW`), 2-decimal, and 3-decimal (`KWD`/`BHD`/`OMR`) currencies | Stripe Embedded Checkout (`ui_mode: 'embedded_page'`)   |

All three gateways normalize webhook amounts back into BreathAway's internal `price * 100` integer unit, and `Transaction.amount` stores `DECIMAL(14, 3)` so three-decimal currencies never truncate.

### Three Ways an Order Moves from `PENDING` to `PAID`

1. **Client Verification Shortcut (`POST /api/v1/payments/orders/:orderId/verify`)**: Triggered right after the user finishes checkout in the browser so credits appear immediately.
2. **Gateway Webhook (`POST /api/v1/webhooks/payments/{stripe,razorpay,cashfree}`)**: Authoritative server-to-server push from the payment provider.
3. **Autonomous Reconciliation (`POST /api/v1/internal/jobs/reconcile-payments`)**: Cloud Scheduler polls every 2 minutes for `PENDING` orders older than 15 minutes (`STALE_AFTER_MINUTES = 15`), settling missed captures and expiring abandoned checkouts after 60 minutes (`EXPIRE_AFTER_MINUTES = 60`, hard ceiling `120` minutes).

No matter which of the three paths arrives first, the database enforces **exactly-once credit fulfillment** via `@@unique([gateway, gatewayTransactionId, type])` and conditional `PENDING -> PAID` updates.

---

## 2. 🚦 State Transitions & Source of Truth

Every web order leaves a complete, timestamped trail across **five linked database tables** so operations never lose the "story" of an order:

| Table                   | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Mutability                                                                                                                        |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------- |
| **`PaymentOrder`**      | Current lifecycle state (`PENDING`, `PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK`, `FAILED`, `EXPIRED`) + frozen monetary amounts in internal `price * 100` smallest unit. `userId` is nullable (`onDelete: SetNull`) with indexed `userPhoneHash` preserved on teardown so financial records survive account deletion.                                                                                                                                                | Current state updates as lifecycle progresses (`onDelete: Restrict` from child tables)                                            |
| **`Transaction`**       | Financial money-movement rows (`type`: `PURCHASE`, `REFUND`, `CHARGEBACK`; `status`: `COMPLETED`, `FAILED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK`; `amount`: `DECIMAL(14, 3)`). Original `PURCHASE` status stays synchronized with `PaymentOrder.status` (`DISPUTED` / `CHARGED_BACK` / `REFUNDED` / `COMPLETED` on `WON`); provisional `CHARGEBACK` rows transition to `FAILED` on `WON` (or out-of-order `WON`) so won disputes never count against `totalNet`.                            | Created per monetary movement; status updates atomically with order/dispute state                                                 |
| **`PaymentRefund`**     | Dedicated record per processed refund (`gatewayRefundId`, `refundType`: `MERCHANT_INITIATED` \| `AUTOMATIC`, `gatewayStatus`, `acquirerRef` ARN/UTR for contesting duplicate UPI/card chargebacks, `amount`, `creditsRevoked`, `reason`, `occurredAt`, PII-scrubbed `rawPayload`).                                                                                                                                                                                                            | Append per unique refund (`onDelete: Restrict` on `paymentOrder` and `refundTransaction`)                                         |
| **`PaymentDispute`**    | Dedicated record per inquiry or chargeback (`gatewayDisputeId`, `disputeType`: `INQUIRY` \| `CHARGEBACK` \| `PRE_ARBITRATION` \| `ARBITRATION`, `status`: `OPEN`, **`WON` = BreathAway won**, **`LOST` = BreathAway lost**, **`CLOSED` = closed inquiry**, `gatewayStatus`, `paymentMethod`, `feeAmount`, `respondBy`, `resolutionSource`, `resolvedBy`, `creditsRequested`, `creditsRevoked`, `likesVoidedCount`, `voidedLikeIds`, `voidedMatchIds`, `accountHeld`, `openedAt`, `closedAt`). | Updated as dispute progresses (`OPEN -> WON/LOST/CLOSED`); terminal states are immutable; `{ opened, closed }` payloads preserved |
| **`PaymentOrderEvent`** | **Append-only chronological audit feed** recording every state transition, inquiry/dispute update, credit clawback/restoration, like void/restore, account hold/restore, and manual admin override with `actorType` (`WEBHOOK` \| `SYSTEM` \| `ADMIN`), `actorId`, exact timestamps (`occurredAt`, `createdAt`), and `previousStatus -> newStatus`.                                                                                                                                           | Strictly append-only (`onDelete: Restrict` on `paymentOrder`)                                                                     |

### Payment Order Finite State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING: Order created (ORDER_CREATED)

    PENDING --> PAID: Verify, capture webhook, or reconciliation (PAYMENT_CAPTURED)
    PENDING --> FAILED: Gateway payment failed (PAYMENT_FAILED)
    PENDING --> EXPIRED: Unpaid past 60m / 120m ceiling (PAYMENT_EXPIRED)

    PAID --> PARTIALLY_REFUNDED: Partial refund processed
    PAID --> REFUNDED: Full refund processed
    PARTIALLY_REFUNDED --> PARTIALLY_REFUNDED: Another partial refund
    PARTIALLY_REFUNDED --> REFUNDED: Cumulative refunds >= order.amount

    PAID --> PAID: Pre-dispute inquiry opened/closed (INQUIRY_OPENED / INQUIRY_CLOSED)
    PAID --> DISPUTED: Formal chargeback opened or inquiry escalated (DISPUTE_OPENED)
    PARTIALLY_REFUNDED --> DISPUTED: Customer disputes remaining charge
    REFUNDED --> DISPUTED: Late dispute notification on refunded order

    DISPUTED --> PAID: Dispute WON & no refunds
    DISPUTED --> PARTIALLY_REFUNDED: Dispute WON & partial refunds exist
    DISPUTED --> REFUNDED: Dispute WON & full refunds exist
    DISPUTED --> CHARGED_BACK: Dispute LOST (DISPUTE_LOST)

    FAILED --> [*]
    EXPIRED --> [*]
```

### Order Status Dictionary (Plain English)

| `PaymentOrderStatus`     | Meaning for Finance & Ops                                                               | User Credits & Access Impact                                                                                  |
| :----------------------- | :-------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| **`PENDING`**            | User started checkout, money not yet captured.                                          | No credits granted yet.                                                                                       |
| **`PAID`**               | Money settled normally. Zero refunds or active disputes.                                | Full plan credits granted (`CreditSource.PURCHASE`).                                                          |
| **`PARTIALLY_REFUNDED`** | Part of the payment was refunded (`0 < cumulativeRefunds < order.amount`).              | Proportional credits clawed back up to available balance. Account stays active.                               |
| **`REFUNDED`**           | Full amount refunded (`cumulativeRefunds >= order.amount`).                             | All remaining unspent order credits clawed back. Account stays active.                                        |
| **`DISPUTED`**           | Customer bank/network dispute (`DisputeStatus.OPEN`) is currently active.               | Remaining credits revoked; shortfall likes/matches voided; user account placed on temporary `SUSPENDED` hold. |
| **`CHARGED_BACK`**       | BreathAway lost the dispute (`DisputeStatus.LOST`); funds permanently reversed by bank. | Credits/likes remain revoked; user stays `SUSPENDED` pending manual admin review.                             |
| **`FAILED`**             | Card/UPI payment declined or dropped.                                                   | No credits granted.                                                                                           |
| **`EXPIRED`**            | Checkout timed out (`>60m` idle or `>120m` hard expiry) without capture.                | No credits granted.                                                                                           |

> [!IMPORTANT]
> **Dispute Naming & Terminal-State Convention (`DisputeStatus`)**:
>
> - `WON` **always means BreathAway WON** the dispute (funds remain with BreathAway).
> - `LOST` **always means BreathAway LOST** the dispute (funds were returned to the cardholder by the bank; Cashfree `DISPUTE_MERCHANT_ACCEPTED` also maps here with `gatewayStatus` preserved).
> - `CLOSED` applies strictly to **pre-dispute inquiries** (e.g., Stripe `warning_closed`) that closed without escalating into a formal chargeback.
> - `WON`, `LOST`, and `CLOSED` are **terminal & immutable** — stale or misordered close webhooks are rejected rather than overwriting a closed dispute.

---

## 3. ⚖️ Refunds vs. Inquiries vs. Chargebacks: Side-by-Side Policy

BreathAway deliberately separates **friendly/merchant refunds**, **pre-dispute bank inquiries**, and **formal customer chargebacks**:

| Behavior                              | Merchant / Gateway **Refund**                                                                                                                                                                              | Pre-Dispute **Inquiry** (`DisputeType.INQUIRY`)                                                                              | Formal **Chargeback / Dispute (`OPEN`)**                                                                                                                                                                         |
| :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trigger Events**                    | Stripe `charge.refunded` (paginates all succeeded refunds when `has_more: true`), Razorpay `refund.processed`, Cashfree `REFUND_STATUS_WEBHOOK` (`SUCCESS`)                                                | Stripe `charge.dispute.created` with `status: 'warning_needs_response'` or `'warning_under_review'` (no funds withdrawn yet) | Stripe `charge.dispute.created` (non-warning) / escalated `charge.dispute.updated` / `funds_withdrawn`, Razorpay `payment.dispute.created`, Cashfree `DISPUTE_CREATED` (`data.order_details`)                    |
| **Account Hold (`SUSPENDED`)?**       | **No.** User continues using the app normally.                                                                                                                                                             | **No.** Never suspends user or revokes sessions until formally escalated to a chargeback.                                    | **Yes.** `User.status = SUSPENDED` (`statusReason: 'Payment dispute opened (<disputeId>)'`), immediate PostgreSQL session & Redis JWT revocation, and email notice (not push, since tokens are revoked).         |
| **Credit Clawback Source**            | `CreditSource.REFUND` (scoped to refunded order's `purchaseTransactionId` bucket so unrelated newer orders are never drained)                                                                              | **None.**                                                                                                                    | `CreditSource.CHARGEBACK`                                                                                                                                                                                        |
| **Partial Amounts**                   | **Cumulative proportional delta**: `Math.floor(creditsGranted * (cumulativeRefunded / order.amount)) - alreadyRevoked` (full remaining credits on full refund) — eliminates sequential floor rounding loss | Records exact inquiry amount & `respondBy` deadline                                                                          | Uses proportional calculation when dispute `amount` is partial (`Math.floor`), or full remaining un-revoked order credits when disputed amount >= `order.amount`.                                                |
| **Minimum Credit Balance**            | Floored at **`0`** (`min(requested, availableBalance, orderBucketRemaining)`). Expired bundles never absorb post-expiry debits (chronological FIFO replay).                                                | Untouched                                                                                                                    | Floored at **`0`** (`min(requested, availableBalance)`). Expired bundles never absorb post-expiry debits.                                                                                                        |
| **Already-Spent Credits (Shortfall)** | **Forgiven / no like reversal.** Already-sent likes and matches are untouched.                                                                                                                             | **None.**                                                                                                                    | **Enforced.** Shortfall (`creditsRequested - creditsRevoked`) scans reverse-chronological `LIKE_USAGE` debits, skips already-inactive likes, and voids active `PENDING`/`MATCHED` likes using actual debit sums. |
| **Customer & Ops Notifications**      | Email + Push receipt summarizing refund amount & credit adjustment.                                                                                                                                        | **Ops alert only** (`LOG_EVENT.PAYMENT_DISPUTE_OPS_ALERT` with `respondBy`). Zero customer or counterpart disruption.        | **Ops alert** + customer **Email** (account hold explanation) + neutral **Push** to affected matched counterparts (zero billing details leaked).                                                                 |
| **Double-Clawback Protection**        | Skips credit clawback if order already has an `OPEN` or `LOST` dispute (e.g., Stripe auto-emitting `charge.refunded` alongside a lost dispute).                                                            | Zero clawback until formal escalation                                                                                        | Tracks cumulative prior `REFUND` + prior dispute revocations so an order never revokes more credits than `creditsGranted`.                                                                                       |

> [!NOTE]
> **Early Webhooks on `PENDING` Orders:** If a refund or dispute webhook arrives while a recent order (`< 24h` old) is still `PENDING` (capture webhook delayed), the API returns retryable **`503 Service Unavailable`** (`PaymentOrderNotReadyException`) so the gateway retries once fulfillment commits instead of dropping the event.

---

## 4. 🧮 Exact Credit Clawback, Like Voiding & Restoration Rules

These worked examples match the exact code in `CreditsService.revokeCreditsForPaymentEvent` and `PaymentLifecycleService`.

### Scenario A: User Still Has Enough Credits (No Likes Voided)

- **Timeline**: User had **5** existing credits, purchased a **5-credit** bundle (total **10**), spent **2 likes** (balance = **8**), then filed a **full chargeback** on the 5-credit order.
- **Outcome**:
  - `creditsRequested = 5`, `availableBalance = 8`.
  - System revokes `min(5, 8) = 5` credits via `CreditLedger (DEBIT, source: CHARGEBACK)`.
  - New credit balance: **`3`** (`8 - 5`).
  - `shortfall = 0` -> **0 likes voided, 0 matches dissolved**.
  - Account is still put on `SUSPENDED` hold while the dispute is `OPEN`.

### Scenario B: User Spent Into the Disputed Bundle (Shortfall -> Likes & Matches Voided)

- **Timeline**: User had **5** existing credits, purchased a **5-credit** bundle (total **10**), sent **6 likes** (`L1..L6`, balance = **4**), and then charged back the 5-credit purchase.
- **Outcome**:
  1. **Balance floored at 0**: System revokes `min(5, 4) = 4` credits -> balance becomes **`0`** (never negative).
  2. **Shortfall computed**: `shortfall = 5 - 4 = 1` credit -> up to `Math.floor(1 / 1) = 1` active like to void (`LikesConfig.CREDITS_PER_LIKE = 1`).
  3. **Targeted active-like attribution (never over-voids)**: System scans the user's `LIKE_USAGE` ledger entries from most recent backwards, skipping likes that are already `WITHDRAWN`, `DELETED`, or `VOIDED`, and summing actual debited amounts per like until the shortfall (`1` credit) is covered — voiding only the active like(s) needed (e.g., `L6`).
  4. **Like & Match Voiding**:
     - `L6` transitions to `LikeStatus.VOIDED` (guarded by `status IN [PENDING, MATCHED] AND deletedAt IS NULL`; snapshot saved in `PaymentDispute.voidedLikeSnapshots` for exact reversal if BreathAway later wins).
     - If `L6` had already formed an active `Match`: that `Match` transitions to `MatchStatus.UNMATCHED` (`deletedAt = now`), the counterpart's like becomes `LikeStatus.VOIDED` — **the innocent counterpart receives no credit penalty and gets a neutral push notification (`MATCH_ENDED_NEUTRAL`) without exposing billing details** — and counterpart audit attribution is logged.
  5. **Account Hold**: User is marked `UserStatus.SUSPENDED`, active `UserSession` rows are revoked, Redis JWT auth cache is invalidated immediately, and an account-hold email is dispatched.

### Scenario C: Dispute Resolved as `WON` (BreathAway Won)

When the bank/gateway resolves the dispute in BreathAway's favor (`charge.dispute.closed` with `status === 'won'`, `payment.dispute.won` / `payment.dispute.closed`, or Cashfree `DISPUTE_CLOSED` with `DISPUTE_MERCHANT_WON`):

1. **Dispute, Order & Purchase Transaction Status**: `PaymentDispute.status = WON`, `closedAt = now`, `resolutionSource` & `resolvedBy` recorded. `PaymentOrder.status` and the original `PURCHASE` `Transaction.status` recalculate cleanly (`REFUNDED` if full refunds exist, `PARTIALLY_REFUNDED` if partial refunds exist, `LOST` -> `CHARGED_BACK`, otherwise restored to **`PAID`** / **`COMPLETED`**), and `PaymentDispute.chargebackTransactionId` transitions to `TransactionStatus.FAILED` so won disputes are excluded from `totalChargebacks` in financial reports.
2. **Credits Restored**: All `creditsRevoked` (e.g., `4` credits in Scenario B) are permanently credited back via `CreditLedger (CREDIT, source: DISPUTE_REVERSAL)`.
3. **Likes & Matches Restored (Expiry-Aware)**:
   - Using `PaymentDispute.voidedLikeSnapshots`, any voided `PENDING` like (e.g., `L6`) is restored back to `PENDING` **only if it has not passed `Like.expiresAt`**, and any dissolved match is restored to `ACTIVE` (`deletedAt = null`, both likes restored to `MATCHED`) **provided**:
     - Both users are still active (`UserStatus.ACTIVE`, `deletedAt === null`).
     - Neither user has blocked the other (`BlocksService.getBlockedPartnerIds`).
     - Both the like(s) and match are still in `VOIDED` / `UNMATCHED` state.
   - **Safe Fallback**: If a `PENDING` like expired, the counterpart was banned/deleted, or a block now exists, it is **not** forced open; instead, `LikesConfig.CREDITS_PER_LIKE` (`1` credit) is granted via deterministic `referenceId = '<disputeId>:likes'` as replacement `DISPUTE_REVERSAL` credit.
4. **Automatic Unsuspend Guard**:
   - The user's `SUSPENDED` status is automatically restored to `ACTIVE` **only if ALL conditions hold**:
     1. `restoreAccountHold !== false` (admin overrides may keep a manual hold)
     2. `dispute.accountHeld === true`
     3. `user.statusReason` still starts with `'Payment dispute opened'` (does not override unrelated moderation/trust-and-safety bans or suspensions)
     4. The user has **zero** other `OPEN` or prior **`LOST`** disputes (repeat-disputers stay `SUSPENDED` for manual admin review).
   - Previously revoked sessions stay invalidated for security; the customer receives a resolution email prompting fresh sign-in.

> [!NOTE]
> **Out-of-Order `WON` Webhooks:** If a gateway sends a `WON` webhook for a dispute without having delivered an `OPEN` webhook first, the system inserts a terminal `PaymentDispute (status: WON)` + `DISPUTE_WON` timeline event directly **without** ever suspending the user, revoking sessions, or touching likes/credits.

### Scenario D: Dispute Resolved as `LOST` (BreathAway Lost)

- `PaymentDispute.status = LOST`, `closedAt = now`.
- `PaymentOrder.status` transitions to **`CHARGED_BACK`** (unless another `OPEN` dispute still exists on the same order).
- Original `PURCHASE` `Transaction.status` transitions to `CHARGED_BACK` if no other `OPEN` disputes remain.
- User stays **`SUSPENDED`** indefinitely until an administrator explicitly reviews and decides whether to unsuspend or keep suspended.

---

## 5. 🔍 What to Look At: Admin APIs & Investigation Checklist

All endpoints live under `PaymentsAdminController` (`/api/v1/admin/payments`) behind **Google OIDC (`AdminOidcAuthGuard`)**:

- **Read endpoints** enforce **Tier 2 Step-Up (`@RequireAdminTotp('session')`)**.
- **Mutating endpoints** enforce **Tier 3 Step-Up (`@RequireAdminTotp('action')`)** with mandatory audit justification and `actorType: 'ADMIN'` attribution.

### Step 1: Triage the Dispute Queue (`GET /api/v1/admin/payments/disputes`)

Filter disputes by `status` (`OPEN`, `WON`, `LOST`, `CLOSED`), `disputeType` (`INQUIRY`, `CHARGEBACK`, `PRE_ARBITRATION`, `ARBITRATION`), `gateway` (`STRIPE`, `RAZORPAY`, `CASHFREE`), `userId`, `paymentOrderId`, `dueBefore` (ISO timestamp for SLA urgency), and `sortBy` (`openedAt` default | `respondBy` ascending):

```http
GET /api/v1/admin/payments/disputes?status=OPEN&sortBy=respondBy&page=1&limit=20
Authorization: Bearer <google_oidc_token>
x-admin-stepup-token: <15m_stepup_session_token>
```

**Key Fields to Read in Each Row (`PaymentDisputeResponseDto`):**

| Field                                                 | What It Tells Ops                                                                                                                                                                      |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disputeType` & `status`                              | `INQUIRY` vs `CHARGEBACK`/`PRE_ARBITRATION`/`ARBITRATION`; `status` (`OPEN`, `WON` = BreathAway won, `LOST` = BreathAway lost, `CLOSED` = closed inquiry).                             |
| `gatewayStatus` & `paymentMethod`                     | Provider status string (e.g., `warning_needs_response`, `DISPUTE_MERCHANT_ACCEPTED`) and method (`upi`, `card`, etc.).                                                                 |
| `gatewayDisputeId`                                    | Exact ID to search in Stripe Dashboard (`dp_...`), Razorpay Dashboard, or Cashfree Dashboard.                                                                                          |
| `amount`, `feeAmount` & `currency`                    | Disputed amount & optional gateway fee in internal `price * 100` smallest currency unit (e.g., `49900` INR = ₹499.00, `999` USD = \$9.99).                                             |
| `reason`                                              | Gateway dispute reason code (e.g., `fraudulent`, `duplicate`, `product_not_received`, `general`).                                                                                      |
| `creditsRequested` vs `creditsRevoked`                | How many credits the order was worth vs. how many unspent credits remained to claw back. If `creditsRevoked < creditsRequested`, the user already spent part of the disputed purchase. |
| `likesVoidedCount`, `voidedLikeIds`, `voidedMatchIds` | Number and exact IDs of likes/matches that had to be cancelled to recover unreturned value.                                                                                            |
| `accountHeld`                                         | `true` if this dispute placed the user on `SUSPENDED` hold (`false` for inquiries, already-held users, or deleted accounts).                                                           |
| `openedAt`, `respondBy`, `closedAt`                   | Dispute open timestamp, bank evidence submission deadline (`respondBy` SLA), and closure timestamp.                                                                                    |
| `resolutionSource` & `resolvedBy`                     | Whether resolved via `WEBHOOK` or `ADMIN`, plus the acting admin identifier (`adminEmailHash` / `adminSub` or `'webhook'`).                                                            |

### Step 2: Inspect the Full Order Timeline (`GET /api/v1/admin/payments/orders/:orderId/timeline`)

Every `PaymentOrder` has a complete lossless narrative endpoint returning:

1. **`order`**: Frozen amount, currency, country, gateway, `gatewayOrderId`, current `status`, `transactionId`.
2. **`refunds`**: Array of all `PaymentRefund` rows (`gatewayRefundId`, `amount`, `creditsRevoked`, `reason`, `occurredAt`).
3. **`disputes`**: Array of all `PaymentDispute` rows for that order.
4. **`events`**: Chronological `PaymentOrderEvent` timeline sorted oldest-to-newest (`ORDER_CREATED -> PAYMENT_CAPTURED -> ...`).

**Timeline Event Types (`PaymentOrderEventType`):**

| Event Type               | Plain-English Meaning                                                                                   |
| :----------------------- | :------------------------------------------------------------------------------------------------------ |
| `ORDER_CREATED`          | Checkout order initiated (`PENDING`).                                                                   |
| `PAYMENT_CAPTURED`       | Payment confirmed via verify, webhook, or reconciliation (`PAID`).                                      |
| `PAYMENT_FAILED`         | Payment failed/declined (`FAILED`, including webhook-driven failures).                                  |
| `PAYMENT_EXPIRED`        | Order expired uncaptured (`EXPIRED`, including webhook-driven expirations).                             |
| `REFUND_PROCESSED`       | Refund recorded (`PARTIALLY_REFUNDED` or `REFUNDED`, with `refundType` and `acquirerRef`).              |
| `INQUIRY_OPENED`         | Pre-dispute bank inquiry opened (no hold or clawback; ops alert emitted).                               |
| `INQUIRY_CLOSED`         | Pre-dispute inquiry closed without escalating to a formal chargeback.                                   |
| `DISPUTE_OPENED`         | Formal chargeback opened or escalated from an inquiry (`DISPUTED`).                                     |
| `DISPUTE_UPDATED`        | Dispute status, phase, or `respondBy` deadline updated by gateway.                                      |
| `CREDITS_REVOKED`        | Unspent credits deducted from balance (`creditsDelta` negative).                                        |
| `LIKES_VOIDED`           | Active likes/matches voided due to credit shortfall.                                                    |
| `ACCOUNT_SUSPENDED`      | User placed on `SUSPENDED` hold and sessions revoked.                                                   |
| `DISPUTE_WON`            | BreathAway won dispute via webhook (`WON`).                                                             |
| `DISPUTE_LOST`           | BreathAway lost dispute via webhook (`LOST`, order -> `CHARGED_BACK`).                                  |
| `ADMIN_DISPUTE_RESOLVED` | Authorized administrator manually resolved an `OPEN` dispute (`WON` or `LOST`, `actorType: 'ADMIN'`).   |
| `CREDITS_RESTORED`       | Credits restored via `DISPUTE_REVERSAL` after dispute `WON` (`creditsDelta` positive).                  |
| `CREDITS_ADJUSTED`       | Manual credit adjustment linked to order lifecycle (reserved enum).                                     |
| `LIKES_RESTORED`         | Previously voided unexpired likes/matches reverted (or fallback credits granted) after dispute `WON`.   |
| `ACCOUNT_RESTORED`       | Temporary `SUSPENDED` hold automatically lifted after dispute `WON`.                                    |
| `ADMIN_HOLD_LIFTED`      | Authorized administrator manually lifted a dispute `SUSPENDED` hold with reason (`actorType: 'ADMIN'`). |

### Step 3: Manual Admin Overrides (Tier 3 `'action'` Step-Up)

Use these only when reconciling a missed webhook or overriding a customer hold after Finance/T&S sign-off:

- **`POST /api/v1/admin/payments/disputes/:disputeId/resolve`**: Resolves an `OPEN` formal dispute (`outcome: 'WON' | 'LOST'`, `reason`, optional `gatewayNote`, optional `restoreAccountHold`), persisting `adminReason` into `PaymentOrderEvent` and `AuditLog`. Returns `400 Bad Request` on `DisputeType.INQUIRY` records and `409 Conflict` if the dispute is already terminal.
- **`POST /api/v1/admin/payments/disputes/:disputeId/lift-hold`**: Restores a dispute-held `SUSPENDED` user (`accountHeld === true` and `statusReason` starting with `'Payment dispute opened'`) to `ACTIVE` with mandatory `reason`, appending `ADMIN_HOLD_LIFTED` to `PaymentOrderEvent` and emitting `AuditActionType.ADMIN_DISPUTE_HOLD_LIFTED` without bypassing unrelated moderation holds.

### Step 4: Cross-Check Transactions, Refunds & Ledger (If Needed)

- **Payment Ledger (`GET /api/v1/admin/transactions?userId=<userId>`)**: Look for `PURCHASE`, `REFUND`, and `CHARGEBACK` rows. (`rawPayload` recursively strips email, phone, Stripe dispute `evidence`, `customer_name`, `billing_address`, `shipping_address`, `customer_purchase_ip`, `vpa`, `ip_address`, `holder_name`, and `card_number` before storage.)
- **Credit Ledger (`CreditLedger` via admin/user audit)**: Look for `source` values `PURCHASE`, `REFUND`, `CHARGEBACK`, and `DISPUTE_REVERSAL`, whose `referenceId` points cleanly to the `Transaction.id` or `PaymentDispute.id` (or `<disputeId>:likes` for fallback replacement credits).
- **Cloud Monitoring Alerting**: Configure a log-based metric alert on `jsonPayload.event="PAYMENT_DISPUTE_OPS_ALERT"` to notify Finance Ops / Trust & Safety of new inquiries and chargebacks before `respondBy`.

---

## 6. 🧠 How to Evaluate: Genuine Customer Mistake vs. Abuse / Fraud

Use this decision rubric when reviewing an `OPEN` or `LOST` dispute or handling a support ticket from a `SUSPENDED` user:

| Signal to Inspect                                                                             | Likely **Genuine Mistake / Bank Auto-Block**                                                                                                                                    | Likely **Intentional / Friendly Fraud**                                                                                                |
| :-------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Usage Pattern Before Dispute** (`creditsRevoked` vs `creditsRequested`, `likesVoidedCount`) | `creditsRevoked === creditsRequested` (`likesVoidedCount === 0`), OR two nearly identical `PAID` orders created minutes apart (double-click / bank retry).                      | Purchased credits, rapidly sent multiple likes (`likesVoidedCount > 0`), and filed dispute shortly afterward to keep matches for free. |
| **Dispute Reason Code** (`reason`)                                                            | `duplicate`, `credit_not_processed`, `subscription_canceled`, `bank_cannot_process`, or user proactively emailed support admitting confusion/family card use.                   | `fraudulent` / unauthorized claim after verified OTP/device login + active messaging in `Match` chats.                                 |
| **Dispute History** (`GET /api/v1/admin/payments/disputes?userId=...`)                        | Zero prior `LOST` or `DISPUTED` orders across history.                                                                                                                          | `>= 1` prior `LOST` disputes or multiple disputes across different orders/gateways.                                                    |
| **Dispute Resolution Behavior**                                                               | Customer calls bank to withdraw dispute -> gateway fires **`WON`** -> system automatically restores credits, un-voids likes/matches, and lifts suspension (if no prior `LOST`). | Dispute resolves **`LOST`** with multiple voided likes/matches and prior dispute history.                                              |

### Recommended Operator Decision Tree

1. **Dispute is `OPEN` & customer contacts support saying "I clicked dispute by accident"**:
   - Do **not** manually lift the suspension before resolution unless finance verifies the withdrawal. Ask the customer to instruct their card issuer/bank to withdraw/close the dispute in BreathAway's favor. As soon as the gateway fires the `WON` webhook, BreathAway automatically restores credits, restores voided likes/matches (or replacement credits), and lifts the hold.
2. **Dispute is `WON`, but user is still `SUSPENDED`**:
   - Check two things in the user's records:
     - Did the user have an **unrelated moderation hold** before the dispute opened (`accountHeld === false`, `statusReason` does not start with `'Payment dispute opened'`)? If so, respect the Trust & Safety hold.
     - Does the user have **`>= 1` prior `LOST` dispute** in `GET /api/v1/admin/payments/disputes?userId=...`? The system intentionally keeps repeat disputers `SUSPENDED` for manual admin sign-off even after a subsequent `WON`.
3. **Dispute is `LOST`**:
   - **Genuine duplicate-charge mistake** (user had 2 `PAID` orders, disputed the extra one, bank ruled `LOST`, zero abuse signals): Review whether a one-time manual unsuspend is appropriate after confirming `CREDITS_REVOKED` already reclaimed the duplicate credits.
   - **Intentional friendly fraud** (`likesVoidedCount > 0`, active match exploitation, or repeat chargebacks): Keep user `SUSPENDED` (or escalate to permanent moderation ban), preserving full audit history in `PaymentOrderEvent` and `PaymentDispute` for gateway representment or compliance evidence.
