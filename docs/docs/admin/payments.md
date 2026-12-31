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

### Supported Web Gateways

| Gateway        | Primary Markets                     | Typical Checkout UX                                     |
| :------------- | :---------------------------------- | :------------------------------------------------------ |
| **`RAZORPAY`** | India (`INR`) & supported cards/UPI | Razorpay Checkout SDK modal + client signature callback |
| **`CASHFREE`** | India (`INR`) cards/UPI/NetBanking  | Cashfree PG v2 SDK session + return redirect            |
| **`STRIPE`**   | Global (`USD`, `EUR`, `INR`, etc.)  | Stripe Embedded Checkout (`ui_mode: 'embedded_page'`)   |

### Three Ways an Order Moves from `PENDING` to `PAID`

1. **Client Verification Shortcut (`POST /api/v1/payments/orders/:orderId/verify`)**: Triggered right after the user finishes checkout in the browser so credits appear immediately.
2. **Gateway Webhook (`POST /api/v1/webhooks/payments/{stripe,razorpay,cashfree}`)**: Authoritative server-to-server push from the payment provider.
3. **Autonomous Reconciliation (`POST /api/v1/internal/jobs/reconcile-payments`)**: Cloud Scheduler polls every 2 minutes for `PENDING` orders older than 15 minutes (`STALE_AFTER_MINUTES = 15`), settling missed captures and expiring abandoned checkouts after 60 minutes (`EXPIRE_AFTER_MINUTES = 60`, hard ceiling `120` minutes).

No matter which of the three paths arrives first, the database enforces **exactly-once credit fulfillment** via `@@unique([gateway, gatewayTransactionId, type])` and conditional `PENDING -> PAID` updates.

---

## 2. 🚦 State Transitions & Source of Truth

Every web order leaves a complete, timestamped trail across **five linked database tables** so operations never lose the "story" of an order:

| Table                   | Role                                                                                                                                                                                                                                                                               | Mutability                                                                                |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **`PaymentOrder`**      | Current lifecycle state (`PENDING`, `PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK`, `FAILED`, `EXPIRED`) + frozen monetary amounts in smallest currency unit (paise / cents).                                                                                | Current state updates as lifecycle progresses                                             |
| **`Transaction`**       | Financial money-movement rows (`type`: `PURCHASE`, `REFUND`, `CHARGEBACK`; `status`: `COMPLETED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK`).                                                                                                                                         | Created per monetary movement; `PURCHASE` status updates to reflect post-purchase outcome |
| **`PaymentRefund`**     | Dedicated record per processed refund (`gatewayRefundId`, `amount`, `creditsRevoked`, `reason`, `occurredAt`, PII-scrubbed `rawPayload`).                                                                                                                                          | Append per unique refund                                                                  |
| **`PaymentDispute`**    | Dedicated record per bank/cardholder dispute (`gatewayDisputeId`, `status`: `OPEN`, **`WON` = BreathAway won**, **`LOST` = BreathAway lost**, `creditsRequested`, `creditsRevoked`, `likesVoidedCount`, `voidedLikeIds`, `voidedMatchIds`, `accountHeld`, `openedAt`, `closedAt`). | Updated when dispute transitions `OPEN -> WON/LOST`                                       |
| **`PaymentOrderEvent`** | **Append-only chronological audit feed** recording every state transition, credit clawback/restoration, like void/restore, and account hold/restore with exact timestamps (`occurredAt`, `createdAt`) and `previousStatus -> newStatus`.                                           | Strictly append-only                                                                      |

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

    PAID --> DISPUTED: Customer opens chargeback (DISPUTE_OPENED)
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
> **Dispute Naming Convention (`DisputeStatus`)**:
> `WON` **always means BreathAway WON** the dispute (funds remain with BreathAway).
> `LOST` **always means BreathAway LOST** the dispute (funds were returned to the cardholder by the bank).

---

## 3. ⚖️ Refunds vs. Chargebacks: Side-by-Side Policy

BreathAway deliberately separates **friendly/merchant refunds** from **customer-initiated chargebacks**:

| Behavior                              | Merchant / Gateway **Refund**                                                                                                                                             | Customer **Chargeback / Dispute (`OPEN`)**                                                                                                                                               |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trigger Events**                    | Stripe `charge.refunded`, Razorpay `refund.processed`, Cashfree `REFUND_STATUS_WEBHOOK` (`SUCCESS`)                                                                       | Stripe `charge.dispute.created`, Razorpay `payment.dispute.created`, Cashfree `DISPUTE_STATUS_WEBHOOK`                                                                                   |
| **Account Hold (`SUSPENDED`)?**       | **No.** User continues using the app normally.                                                                                                                            | **Yes.** `User.status = SUSPENDED` (`statusReason: 'Payment dispute opened (<disputeId>)'`), plus immediate PostgreSQL session & Redis JWT revocation.                                   |
| **Credit Clawback Source**            | `CreditSource.REFUND`                                                                                                                                                     | `CreditSource.CHARGEBACK`                                                                                                                                                                |
| **Partial Amounts**                   | Proportional: `Math.floor(creditsGranted * (refundAmount / order.amount))`, capped by un-revoked credits on that order.                                                   | Uses proportional calculation when dispute `amount` is partial (`Math.floor`), or full remaining un-revoked order credits when disputed amount >= `order.amount`.                        |
| **Minimum Credit Balance**            | Floored at **`0`** (`Math.min(requested, availableBalance)`). Future purchases are never silently taxed for old debt.                                                     | Floored at **`0`** (`Math.min(requested, availableBalance)`).                                                                                                                            |
| **Already-Spent Credits (Shortfall)** | **Forgiven / no like reversal.** Already-sent likes and matches are untouched.                                                                                            | **Enforced.** Shortfall (`creditsRequested - creditsRevoked`) voids recent active likes (`PENDING` or `MATCHED`) and dissolves active `Match` rows created against those unpaid credits. |
| **Double-Clawback Protection**        | Skips credit clawback if order already has an `OPEN` or `LOST` dispute (e.g., Stripe often emits `charge.refunded` automatically alongside `charge.dispute.closed` lost). | Tracks cumulative prior `REFUND` + prior dispute revocations so an order never revokes more credits than `creditsGranted`.                                                               |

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
  3. **Targeted like attribution (never over-voids)**: System scans the user's `LIKE_USAGE` ledger entries from most recent backwards until the shortfall (`1` credit) is covered, so **only `L6`** (the like funded by the unpaid credits) is voided — never `L1..L5` from legitimate buckets.
     - Already-deleted (`DELETED`) likes in that slice are not voidable and never cascade backward to void older legitimate likes.
  4. **Like & Match Voiding**:
     - `L6` transitions to `LikeStatus.VOIDED` (snapshot saved in `PaymentDispute.voidedLikeSnapshots` for exact restoration if BreathAway later wins).
     - If `L6` had already formed an active `Match`: that `Match` transitions to `MatchStatus.UNMATCHED` (`deletedAt = now`), and the counterpart's like becomes `LikeStatus.VOIDED` — **the innocent counterpart user receives no penalty or credit deduction**.
  5. **Account Hold**: User is marked `UserStatus.SUSPENDED`, active `UserSession` rows are revoked, and Redis JWT auth cache is invalidated immediately.

### Scenario C: Dispute Resolved as `WON` (BreathAway Won)

When the bank/gateway resolves the dispute in BreathAway's favor (`charge.dispute.closed` with `status === 'won'`, `payment.dispute.won`, or Cashfree `WON`/`DISPUTE_WON`):

1. **Dispute & Order Status**: `PaymentDispute.status = WON`, `closedAt = now`. `PaymentOrder.status` recalculates cleanly (`REFUNDED` if full refunds exist, `PARTIALLY_REFUNDED` if partial refunds exist, `LOST` -> `CHARGED_BACK`, otherwise restored to **`PAID`**).
2. **Credits Restored**: All `creditsRevoked` (e.g., `4` credits in Scenario B) are permanently credited back via `CreditLedger (CREDIT, source: DISPUTE_REVERSAL)`.
3. **Likes & Matches Restored**:
   - Using `PaymentDispute.voidedLikeSnapshots`, any voided `PENDING` like (e.g., `L6`) is restored back to `PENDING`, and any dissolved match is restored to `ACTIVE` (`deletedAt = null`, both likes restored to `MATCHED`) **provided**:
     - Both users are still active (`UserStatus.ACTIVE`, `deletedAt === null`).
     - Neither user has blocked the other (`BlocksService.getBlockedPartnerIds`).
     - Both the like(s) and match are still in `VOIDED` / `UNMATCHED` state.
   - **Safe Fallback**: If the counterpart was banned/deleted or a block now exists, the match is **not** forced open; instead, `LikesConfig.CREDITS_PER_LIKE` (`1` credit) is granted as replacement `DISPUTE_REVERSAL` credit for that un-restorable like.
4. **Automatic Unsuspend Guard**:
   - The user's `SUSPENDED` status is automatically restored to `ACTIVE` **only if ALL three conditions hold**:
     1. `dispute.accountHeld === true`
     2. `user.statusReason` still starts with `'Payment dispute opened'` (does not override unrelated moderation/trust-and-safety bans or suspensions)
     3. The user has **zero** other `OPEN` or prior **`LOST`** disputes (repeat-disputers stay `SUSPENDED` for manual admin review).

> [!NOTE]
> **Out-of-Order `WON` Webhooks:** If a gateway sends a `WON` webhook for a dispute without having delivered an `OPEN` webhook first, the system inserts a terminal `PaymentDispute (status: WON)` + `DISPUTE_WON` timeline event directly **without** ever suspending the user, revoking sessions, or touching likes/credits.

### Scenario D: Dispute Resolved as `LOST` (BreathAway Lost)

- `PaymentDispute.status = LOST`, `closedAt = now`.
- `PaymentOrder.status` transitions to **`CHARGED_BACK`** (unless another `OPEN` dispute still exists on the same order).
- Original `PURCHASE` `Transaction.status` transitions to `CHARGED_BACK` if no other `OPEN` disputes remain.
- User stays **`SUSPENDED`** indefinitely until an administrator explicitly reviews and decides whether to unsuspend or keep suspended.

---

## 5. 🔍 What to Look At: Admin APIs & Investigation Checklist

Both investigation endpoints live under `PaymentsAdminController` (`/api/v1/admin/payments`) and require **Google OIDC (`AdminOidcAuthGuard`)** + **Tier 2 Step-Up (`@RequireAdminTotp('session')`)**.

### Step 1: Check the Dispute Queue (`GET /api/v1/admin/payments/disputes`)

Filter disputes by `status` (`OPEN`, `WON`, `LOST`), `gateway` (`STRIPE`, `RAZORPAY`, `CASHFREE`), `userId`, or `paymentOrderId`:

```http
GET /api/v1/admin/payments/disputes?status=OPEN&page=1&limit=20
Authorization: Bearer <google_oidc_token>
x-admin-stepup-token: <15m_stepup_session_token>
```

**Key Fields to Read in Each Row (`PaymentDisputeResponseDto`):**

| Field                                                 | What It Tells Ops                                                                                                                                                                      |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                              | `OPEN` (under review at bank), `WON` (BreathAway won), `LOST` (BreathAway lost).                                                                                                       |
| `gatewayDisputeId`                                    | Exact ID to search in Stripe Dashboard (`dp_...`), Razorpay Dashboard, or Cashfree Dashboard.                                                                                          |
| `amount` & `currency`                                 | Disputed monetary amount in **smallest currency unit** (e.g., `49900` INR = ₹499.00, `999` USD = \$9.99).                                                                              |
| `reason`                                              | Gateway dispute reason code (e.g., `fraudulent`, `duplicate`, `product_not_received`, `general`).                                                                                      |
| `creditsRequested` vs `creditsRevoked`                | How many credits the order was worth vs. how many unspent credits remained to claw back. If `creditsRevoked < creditsRequested`, the user already spent part of the disputed purchase. |
| `likesVoidedCount`, `voidedLikeIds`, `voidedMatchIds` | Number and exact IDs of likes/matches that had to be cancelled to recover unreturned value.                                                                                            |
| `accountHeld`                                         | `true` if this dispute placed the user on `SUSPENDED` hold (`false` if account was already under a moderation/unrelated hold or deleted).                                              |
| `openedAt` / `closedAt`                               | Exact dispute timestamps from gateway/backend.                                                                                                                                         |

### Step 2: Inspect the Full Order Timeline (`GET /api/v1/admin/payments/orders/:orderId/timeline`)

Every `PaymentOrder` has a complete lossless narrative endpoint returning:

1. **`order`**: Frozen amount, currency, country, gateway, `gatewayOrderId`, current `status`, `transactionId`.
2. **`refunds`**: Array of all `PaymentRefund` rows (`gatewayRefundId`, `amount`, `creditsRevoked`, `reason`, `occurredAt`).
3. **`disputes`**: Array of all `PaymentDispute` rows for that order.
4. **`events`**: Chronological `PaymentOrderEvent` timeline sorted oldest-to-newest (`ORDER_CREATED -> PAYMENT_CAPTURED -> ...`).

**Timeline Event Types (`PaymentOrderEventType`):**

| Event Type          | Plain-English Meaning                                                                  |
| :------------------ | :------------------------------------------------------------------------------------- |
| `ORDER_CREATED`     | Checkout order initiated (`PENDING`).                                                  |
| `PAYMENT_CAPTURED`  | Payment confirmed via verify, webhook, or reconciliation (`PAID`).                     |
| `PAYMENT_FAILED`    | Payment failed/declined (`FAILED`).                                                    |
| `PAYMENT_EXPIRED`   | Order expired uncaptured (`EXPIRED`).                                                  |
| `REFUND_PROCESSED`  | Refund recorded (`PARTIALLY_REFUNDED` or `REFUNDED`).                                  |
| `DISPUTE_OPENED`    | Customer opened chargeback (`DISPUTED`).                                               |
| `CREDITS_REVOKED`   | Unspent credits deducted from balance (`creditsDelta` negative).                       |
| `LIKES_VOIDED`      | Active likes/matches voided due to credit shortfall.                                   |
| `ACCOUNT_SUSPENDED` | User placed on `SUSPENDED` hold and sessions revoked.                                  |
| `DISPUTE_WON`       | BreathAway won dispute (`WON`).                                                        |
| `DISPUTE_LOST`      | BreathAway lost dispute (`LOST`, order -> `CHARGED_BACK`).                             |
| `CREDITS_RESTORED`  | Credits restored via `DISPUTE_REVERSAL` after dispute `WON` (`creditsDelta` positive). |
| `LIKES_RESTORED`    | Previously voided likes/matches reverted back to active after dispute `WON`.           |
| `ACCOUNT_RESTORED`  | Temporary `SUSPENDED` hold automatically lifted after dispute `WON`.                   |

### Step 3: Cross-Check Transactions & Ledger (If Needed)

- **Payment Ledger (`GET /api/v1/admin/transactions?userId=<userId>`)**: Look for `PURCHASE`, `REFUND`, and `CHARGEBACK` rows. (`rawPayload` has contact PII automatically scrubbed before storage.)
- **Credit Ledger (`CreditLedger` via admin/user audit)**: Look for `source` values `PURCHASE`, `REFUND`, `CHARGEBACK`, and `DISPUTE_REVERSAL`, whose `referenceId` points cleanly to the `Transaction.id` or `PaymentDispute.id`.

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
