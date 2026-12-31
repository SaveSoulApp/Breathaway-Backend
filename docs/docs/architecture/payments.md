---
sidebar_position: 7
---

# 💳 Web Payments Architecture & Gateway Orchestration

This document details the system-wide architecture, security model, and execution workflows for the **BreathAway Web Payments System**.

---

## 🎯 Architectural Rationale & Core Principles

The payments engine is architected around four core pillars:

1. **The "Dumb Web App" Model**: The web frontend never decides which gateway to use, never calculates prices, and never sends payable monetary amounts to the backend. It only sends purchase intent (`planId`). The backend acts as the single source of truth for routing, currency selection, regional pricing, and checkout mechanics.
2. **Provider-Agnostic Gateway Routing**: The checkout layer is decoupled from concrete payment providers (Stripe, Razorpay, Cashfree, Decentro, RevenueCat) through the **Adapter Pattern** and database-backed dynamic routing (`PaymentGatewayRoute`). Gateways can be enabled, disabled, or reprioritized per country without deploying code.

> **Provider Setup Runbooks:** For step-by-step instructions on configuring API keys, permissions, webhooks, and GCP secrets across `dev` and `prod`, see [Payment Gateways Setup Overview](../payments/setup-overview.md).

3. **Defense-in-Depth & Zero-Trust Security**: Browser callbacks are treated strictly as UI hints, never as proof of payment. Fulfillment occurs only after server-side cryptographic signature validation (HMAC-SHA256 with constant-time equality checks) or verified webhook ingestion with raw-body validation.
4. **Resilient At-Least-Once Idempotency**: Distributed payment systems inherently deliver duplicate events across webhooks, client callbacks, and background sweepers. The database guarantees atomicity through conditional state transitions and unique financial ledger constraints.

---

## 🏗 System Topology

The following diagram illustrates how the web client, the stateless NestJS application running on GCP Cloud Run, the Cloud SQL database, and external payment providers interact:

```mermaid
flowchart TD
    subgraph ClientLayer["Client Layer (Web Application)"]
        UI["BreathAway Web App<br/>(Dumb Frontend)"]
        SDK["Provider SDK<br/>(e.g., Razorpay Checkout Modal)"]
    end

    subgraph BackendLayer["GCP Cloud Run (NestJS Modular Monolith)"]
        PC["PaymentsController"]
        PS["PaymentsService"]
        PLS["PaymentLifecycleService<br/>(Refunds, Disputes & Timelines)"]
        DRE["Dynamic Routing Engine<br/>(PaymentGatewayRoute)"]
        GA["Gateway Adapter Layer<br/>(Razorpay / Cashfree / Stripe)"]
        WH["WebhooksController<br/>(Razorpay / Cashfree / Stripe Handlers)"]
        REC["PaymentsReconciliationService<br/>(Cloud Scheduler Every 2m)"]
        EE["EventEmitter2<br/>(Decoupled Domain Events)"]
    end

    subgraph DataLayer["Cloud SQL (PostgreSQL)"]
        PO[("PaymentOrder<br/>(State Machine)")]
        TX[("Transaction<br/>(PURCHASE / REFUND / CHARGEBACK)")]
        PR[("PaymentRefund & PaymentDispute")]
        POE[("PaymentOrderEvent<br/>(Lossless Timeline)")]
        CL[("CreditLedger<br/>(Double-Entry Ledger)")]
        PGR[("PaymentGatewayRoute<br/>(Routing Config)")]
    end

    subgraph ExternalGateways["External Payment Providers"]
        RZP_API["Razorpay Orders API"]
        RZP_HOOK["Razorpay Webhook Delivery"]
        CF_API["Cashfree Orders API"]
        CF_HOOK["Cashfree Webhook Delivery"]
        ST_API["Stripe Checkout Sessions API"]
        ST_HOOK["Stripe Webhook Delivery"]
        POLL_API["Gateway Status Polling APIs"]
    end

    subgraph NotificationLayer["Asynchronous Notifications"]
        NEL["NotificationEventsListener"]
        PSUB["GCP Pub/Sub Pipeline"]
    end

    %% Flow connections
    UI -->|"1. POST /payments/orders { planId }"| PC
    PC --> PS
    PS -->|"Resolve route & price"| DRE
    DRE --> PGR
    PS -->|"Initialize order"| GA
    GA -->|"Create gateway order"| RZP_API
    GA -->|"Create order & session"| CF_API
    GA -->|"Create embedded session"| ST_API
    PS -->|"Insert PENDING order"| PO
    PS -->|"Return action (SDK config / session)"| UI

    UI -->|"2. Open modal"| SDK
    SDK -->|"User completes payment"| RZP_API
    SDK -->|"User completes payment"| CF_API
    SDK -->|"User completes payment"| ST_API

    %% Dual path fulfillment
    SDK -->|"3a. Callback with signature"| UI
    UI -->|"POST /payments/orders/:id/verify"| PC
    PC -->|"Server-side HMAC / status check & fulfil"| PS

    RZP_HOOK -->|"3b. payment.captured webhook"| WH
    CF_HOOK -->|"3b. PAYMENT_SUCCESS_WEBHOOK"| WH
    ST_HOOK -->|"3b. checkout.session.completed"| WH
    WH -->|"Verify signature & fulfil"| PS
    WH -->|"Refund / Dispute webhook"| PLS

    REC -->|"3c. Sweep stale orders (>15m)"| POLL_API
    REC -->|"Auto-settle"| PS

    %% Database transaction
    PS -->|"Atomic DB Transaction"| PO
    PS -->|"Atomic DB Transaction"| TX
    PS -->|"Atomic DB Transaction"| CL
    PS -->|"Record ORDER_CREATED / CAPTURED"| POE
    PLS -->|"Atomic Refund / Dispute TX"| PO
    PLS -->|"REFUND / CHARGEBACK Row"| TX
    PLS -->|"Audit & State Snapshots"| PR
    PLS -->|"Append Lifecycle Events"| POE
    PLS -->|"Revoke / Restore Credits"| CL

    %% Events
    PS -->|"Emit PAYMENT_COMPLETED_EVENT"| EE
    PLS -->|"Emit REFUNDED / DISPUTED / RESOLVED"| EE
    EE -->|"Async listen"| NEL
    NEL -->|"Dispatch"| PSUB
```

---

## 🔄 End-to-End Payment Lifecycle

The system operates across five distinct phases: Order Creation, Checkout Execution, Client Verification Shortcut, Asynchronous Webhook Fulfillment, and Cron Reconciliation.

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    actor Browser as Dumb Web App
    participant API as PaymentsController / Service
    participant Gateway as Razorpay Orders API
    participant DB as PostgreSQL (Prisma $transaction)
    participant Webhook as WebhooksController
    participant Cron as PaymentsReconciliationService

    %% Phase 1: Order Creation
    rect rgb(240, 248, 255)
        Note over User, DB: Phase 1: Order Creation & Server-Side Routing
        User ->> Browser: Clicks "Buy Plan"
        Browser ->> API: POST /payments/orders { planId }
        API ->> DB: Query SubscriptionPlan & localized SubscriptionPlanPrice
        API ->> DB: Query PaymentGatewayRoute (for country + amount)
        API ->> Gateway: Create gateway order (amount in paise, receipt)
        Gateway -->> API: Order created (id: order_xyz, created_at)
        API ->> DB: Insert PaymentOrder (status: PENDING, gatewayOrderId: order_xyz)
        API -->> Browser: 201 Created { orderId, provider: "RAZORPAY", action: { type: "sdk", keyId, gatewayOrderId } }
    end

    %% Phase 2: Checkout Execution
    rect rgb(255, 250, 240)
        Note over Browser, Gateway: Phase 2: Checkout Execution
        Browser ->> User: Opens Razorpay Checkout Modal (using action payload)
        User ->> Gateway: Submits payment (UPI, Card, NetBanking)
        Gateway -->> User: Payment Approved
    end

    %% Phase 3: Client Verification Shortcut
    rect rgb(240, 255, 240)
        Note over Browser, DB: Phase 3: Client Verification Shortcut (Immediate Access)
        Gateway -->> Browser: Checkout callback { razorpay_order_id, razorpay_payment_id, razorpay_signature }
        Browser ->> API: POST /payments/orders/:id/verify { signatures }
        API ->> API: Verify HMAC-SHA256(order_id + "|" + payment_id, secret) with timingSafeEqual
        alt Signature Valid & Order PENDING
            API ->> DB: $transaction [Update PaymentOrder to PAID, Insert Transaction, Grant Credits]
            API ->> API: Emit PAYMENT_COMPLETED_EVENT (async notifications)
            API -->> Browser: 200 OK { status: "PAID", creditsGranted: 10 }
            Browser ->> User: Display Success Screen & updated credits
        else Order Already PAID (Webhook arrived first)
            API -->> Browser: 200 OK { status: "PAID", creditsGranted: 10 } (Idempotent Return)
        end
    end

    %% Phase 4: Webhook Fulfillment
    rect rgb(255, 245, 245)
        Note over Gateway, DB: Phase 4: Asynchronous Webhook Fulfillment (Guaranteed Ingestion)
        Gateway ->> Webhook: POST /api/v1/webhooks/payments/razorpay (event: payment.captured)
        Webhook ->> Webhook: Validate rawBody HMAC signature
        Webhook ->> DB: Find PaymentOrder by gatewayOrderId
        alt Order is still PENDING
            Webhook ->> DB: $transaction [Update PaymentOrder to PAID, Insert Transaction, Grant Credits]
            Webhook ->> Webhook: Emit PAYMENT_COMPLETED_EVENT
            Webhook -->> Gateway: 200 OK
        else Order already PAID (via Phase 3)
            Webhook -->> Gateway: 200 OK (Idempotent early exit)
        end
    end

    %% Phase 5: Reconciliation Safety Net
    rect rgb(245, 240, 255)
        Note over Cron, Gateway: Phase 5: Reconciliation Safety Net (Cloud Scheduler Every 2 Minutes)
        Cron ->> DB: Query PENDING orders created > 15 minutes ago
        loop For each stale order
            Cron ->> Gateway: Always poll gateway order status first
            alt Gateway status is CAPTURED / PAID
                Cron ->> DB: $transaction [Mark PAID, Insert Transaction, Grant Credits, Record PAYMENT_CAPTURED]
                Cron ->> Cron: Emit PAYMENT_COMPLETED_EVENT
            else Gateway status is FAILED / CANCELLED
                Cron ->> DB: Update PaymentOrder to FAILED + record PAYMENT_FAILED
            else Gateway still PENDING and age > 60 minutes (or poll failed & age > 120 minutes)
                Cron ->> DB: Update PaymentOrder to EXPIRED + record PAYMENT_EXPIRED
            end
        end
    end
```

---

## 🚦 Payment Order Finite State Machine

The lifecycle of every payment order is governed by a strict finite state machine tracked in `PaymentOrder.status`:

```mermaid
stateDiagram-v2
    [*] --> PENDING: Backend creates PaymentOrder (ORDER_CREATED)

    PENDING --> PAID: Verify, capture webhook, or reconciliation (PAYMENT_CAPTURED)
    PENDING --> FAILED: Gateway payment failed (PAYMENT_FAILED)
    PENDING --> EXPIRED: Unpaid past 60m soft / 120m hard ceiling (PAYMENT_EXPIRED)

    PAID --> PARTIALLY_REFUNDED: Partial refund processed
    PAID --> REFUNDED: Full refund processed
    PARTIALLY_REFUNDED --> PARTIALLY_REFUNDED: Additional partial refund
    PARTIALLY_REFUNDED --> REFUNDED: Cumulative refunds >= order.amount

    PAID --> PAID: Pre-dispute inquiry (INQUIRY_OPENED / INQUIRY_CLOSED)
    PAID --> DISPUTED: Formal chargeback opened or escalated (DISPUTE_OPENED)
    PARTIALLY_REFUNDED --> DISPUTED: Customer disputes order
    REFUNDED --> DISPUTED: Late dispute webhook on refunded order

    DISPUTED --> PAID: Dispute WON & zero refunds
    DISPUTED --> PARTIALLY_REFUNDED: Dispute WON & partial refunds exist
    DISPUTED --> REFUNDED: Dispute WON & full refunds exist
    DISPUTED --> CHARGED_BACK: Dispute LOST (DISPUTE_LOST)

    FAILED --> [*]
    EXPIRED --> [*]
```

### State Transition Rules

| Initial State                                  | Target State                                   | Triggering Actor                                         | Invariant Enforced                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :--------------------------------------------- | :--------------------------------------------- | :------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`[*]`**                                      | **`PENDING`**                                  | `PaymentsService.createOrder`                            | Amount derived server-side from `SubscriptionPlanPrice`; `ORDER_CREATED` recorded in `PaymentOrderEvent`.                                                                                                                                                                                                                                                                                                                                                                          |
| **`PENDING`**                                  | **`PAID`**                                     | Client Verify, Webhook, or Reconciliation                | Atomic transition inside `$transaction` with conditional `where: { status: PENDING }`, `PURCHASE` transaction, credit grant, and `PAYMENT_CAPTURED` event.                                                                                                                                                                                                                                                                                                                         |
| **`PENDING`**                                  | **`FAILED`**                                   | Client Self-Heal, Webhook, or Reconciliation             | Terminal failure recorded with `PAYMENT_FAILED` event without granting credits.                                                                                                                                                                                                                                                                                                                                                                                                    |
| **`PENDING`**                                  | **`EXPIRED`**                                  | `PaymentsReconciliationService` or Webhook               | Orders still unpaid after 60m (soft) / 120m (hard ceiling) transition to `EXPIRED` with `PAYMENT_EXPIRED` event.                                                                                                                                                                                                                                                                                                                                                                   |
| **`PAID` / `PARTIALLY_REFUNDED`**              | **`PARTIALLY_REFUNDED`** or **`REFUNDED`**     | Refund Webhook (`PaymentLifecycleService.processRefund`) | Idempotent `(gateway, gatewayRefundId)` `PaymentRefund` (`refundType`, `acquirerRef`) + `REFUND` `Transaction`, cumulative-proportional order-scoped credit clawback (`CreditSource.REFUND`), no holds/like voiding. Throws retryable `503` if order `< 24h` `PENDING`.                                                                                                                                                                                                            |
| **`PAID` / `PARTIALLY_REFUNDED` / `REFUNDED`** | **`PAID` (unchanged)**                         | Inquiry Webhook (`INQUIRY_OPEN` / `INQUIRY_CLOSED`)      | Pre-dispute inquiry (`DisputeType.INQUIRY`) recorded with `respondBy` + `PAYMENT_DISPUTE_OPS_ALERT` log only; closes to `DisputeStatus.CLOSED` with zero holds, clawbacks, or like/match changes.                                                                                                                                                                                                                                                                                  |
| **`PAID` / `PARTIALLY_REFUNDED` / `REFUNDED`** | **`DISPUTED`**                                 | Formal Chargeback (`OPEN` or escalated `UPDATE`)         | Idempotent `PaymentDispute (OPEN)` + `CHARGEBACK` `Transaction`, remaining credit clawback (`CreditSource.CHARGEBACK`), active-like shortfall voiding using actual debit amounts, temporary `SUSPENDED` hold, customer email, and neutral counterpart push. Throws retryable `503` if `< 24h` `PENDING`.                                                                                                                                                                           |
| **`DISPUTED`**                                 | **`PAID` / `PARTIALLY_REFUNDED` / `REFUNDED`** | Dispute `WON` Webhook or Admin Resolve                   | Terminal state guard (`status === OPEN`; admin resolve rejects `INQUIRY` with `400` and logs `adminReason`), credits restored (`CreditSource.DISPUTE_REVERSAL`), `chargebackTransactionId` marked `TransactionStatus.FAILED` (excluded from `totalChargebacks`), unexpired voided likes/matches safely restored (or deterministic `<disputeId>:likes` fallback credits), `PURCHASE` `Transaction.status` synced, auto-unsuspend only if no unrelated hold or prior `LOST` dispute. |
| **`DISPUTED`**                                 | **`CHARGED_BACK`**                             | Dispute `LOST` Webhook or Admin Resolve                  | Terminal state guard (`status === OPEN`; admin resolve rejects `INQUIRY` with `400`), `PaymentDispute.status = LOST`; order and original purchase transaction marked `CHARGED_BACK`; user remains `SUSPENDED` for manual admin review (`lift-hold` guards against lifting unrelated moderation holds).                                                                                                                                                                             |

---

## 🔒 Data Invariants & Double-Grant Prevention

To guarantee financial integrity and full historical traceability under concurrent webhook deliveries, the architecture uses **five linked database entities** inside `runInTransactionWithPostCommit`:

```
┌──────────────────────────────────────────┐        ┌──────────────────────────────────────────┐
│               PaymentOrder               │ 1────N │               Transaction                │
├──────────────────────────────────────────┤        ├──────────────────────────────────────────┤
│ id: String (ULID)                        │        │ id: String (ULID)                        │
│ status: PaymentOrderStatus               │        │ gateway: PaymentGateway                  │
│ gateway: PaymentGateway                  │        │ gatewayTransactionId: String             │
│ gatewayOrderId: String                   │        │ type: PURCHASE | REFUND | CHARGEBACK     │
│ transactionId: String? (PURCHASE FK)     │        │ status: COMPLETED | REFUNDED | DISPUTED  │
└──────────────────────────────────────────┘        └──────────────────────────────────────────┘
       │ 1                         │ 1                     @@unique([gateway, gatewayTransactionId, type])
       ├─── N PaymentRefund        │
       │      @@unique([gateway, gatewayRefundId])
       ├─── N PaymentDispute
       │      @@unique([gateway, gatewayDisputeId])
       └─── N PaymentOrderEvent (append-only chronological timeline)
```

### Why Separate `PaymentOrder`, `Transaction`, `PaymentRefund`, `PaymentDispute`, and `PaymentOrderEvent`?

1. **Lifecycle vs Ledger**: `PaymentOrder` represents the checkout and post-payment aggregate state (`PENDING -> PAID -> PARTIALLY_REFUNDED / REFUNDED / DISPUTED / CHARGED_BACK`). `Transaction` records every discrete money movement (`PURCHASE`, `REFUND`, `CHARGEBACK`) keyed by `@@unique([gateway, gatewayTransactionId, type])` so a single gateway payment ID can legally have both a `PURCHASE` row and a `CHARGEBACK` row without colliding.
2. **Gateway ID Disconnect**: At checkout initialization, only `gatewayOrderId` (e.g. `order_PZzFN...` or `cs_test_...`) exists. Payment (`pay_...`, `pi_...`), refund (`rfnd_...`, `re_...`), and dispute (`dp_...`) IDs arrive in downstream events.
3. **Normalized Refund & Dispute Metadata**: Keeping gateway-specific refund fields, voided-like snapshots (`voidedLikeSnapshots`), and resolution state inside `PaymentRefund` and `PaymentDispute` keeps the core `Transaction` table lean and queryable.
4. **Lossless Narrative (`PaymentOrderEvent`)**: Every order transition, credit delta, like void/restoration, and account suspension/restoration writes an immutable timestamped row exposed via `GET /api/v1/admin/payments/orders/:orderId/timeline`.

### Atomic Fulfillment Transaction

Fulfillment is executed inside an atomic `runInTransactionWithPostCommit` transaction:

```typescript
await runInTransactionWithPostCommit(this.prisma, async (tx) => {
  // 1. Conditional update: only updates if still PENDING (guards against race conditions)
  await tx.paymentOrder.update({
    where: { id: order.id, status: PaymentOrderStatus.PENDING },
    data: { status: PaymentOrderStatus.PAID },
  });

  // 2. Ledger insert: @@unique([gateway, gatewayTransactionId, type]) prevents double-recording
  const transaction = await this.transactionsService.record(
    {
      userId: order.userId ?? undefined,
      gateway: order.gateway,
      gatewayTransactionId: gatewayPaymentId,
      gatewayEventId: gatewayOrderId,
      status: TransactionStatus.COMPLETED,
      environment,
      channel: TransactionChannel.WEB,
      productId: order.planId,
      creditsGranted: order.plan.creditsGranted,
      amount: internalAmountToMajorDecimal(order.amount, order.currency),
      currency: order.currency,
      countryCode: order.countryCode,
      occurredAt: DateUtil.now().toISOString(),
      rawPayload,
    },
    tx,
  );

  // 3. Link transaction back to order
  await tx.paymentOrder.update({
    where: { id: order.id },
    data: { transactionId: transaction.id },
  });

  // 4. Grant permanent PURCHASE credits (skipped if order was anonymized via userId = null)
  if (order.userId) {
    await this.creditsService.grantCredits(
      {
        userId: order.userId,
        amount: order.plan.creditsGranted,
        source: CreditSource.PURCHASE,
        referenceId: transaction.id,
      },
      tx,
    );
  }

  // 5. Append lossless PAYMENT_CAPTURED event to the order timeline
  await this.paymentLifecycleService.recordOrderEvent(tx, {
    paymentOrderId: order.id,
    eventType: PaymentOrderEventType.PAYMENT_CAPTURED,
    previousStatus: PaymentOrderStatus.PENDING,
    newStatus: PaymentOrderStatus.PAID,
    transactionId: transaction.id,
    gatewayEventId: gatewayPaymentId,
    amount: order.amount,
    creditsDelta: order.plan.creditsGranted,
    metadata: { gateway: order.gateway, gatewayOrderId },
  });
});
```

### Concurrency Race Condition Defenses

- **Prisma Error `P2002` (Unique Constraint Violation)**: Occurs if concurrent deliveries race on `Transaction(gateway, gatewayTransactionId, type)`, `PaymentRefund(gateway, gatewayRefundId)`, or `PaymentDispute(gateway, gatewayDisputeId)`. Caught and treated as a safe idempotent no-op without double-granting or double-clawing back credits.
- **Per-Order Row Serialization & Terminal-State Guards**: `PaymentLifecycleService` acquires `SELECT id FROM "PaymentOrder" WHERE id = ${orderId} FOR UPDATE` inside `runInTransactionWithPostCommit` before computing cumulative refunds/revocations or mutating likes and matches, and enforces `freshDispute.status === DisputeStatus.OPEN` before closing any dispute so stale webhooks never overwrite terminal `WON` / `LOST` / `CLOSED` outcomes.
- **Anonymized Financial Retention (`onDelete: SetNull` / `Restrict`)**: `PaymentOrder.userId` is nullable (`onDelete: SetNull`) with `userPhoneHash` preserved on teardown, while child tables (`PaymentRefund`, `PaymentDispute`, `PaymentOrderEvent`, and `PaymentRefund.refundTransaction`) use `onDelete: Restrict` so hard user deletions never cascade-erase chargeback evidence or tax records.
- **Shared Multi-Currency Scaling (`currency-units.utils.ts`)**: `PaymentOrder.amount` uses internal `price * 100` integers across all gateways; `toGatewayUnitAmount` / `fromGatewayUnitAmount` normalize zero-decimal (`JPY`, `KRW`, `VND`, …) and three-decimal (`KWD`, `BHD`, `OMR`, …) currencies on Stripe while `isCurrencySupportedByGateway` blocks unsupported non-2-decimal currencies on Razorpay/Cashfree, and `Transaction.amount` stores `DECIMAL(14, 3)`.
- **Prisma Error `P2025` (Record to update not found)**: Occurs on the conditional `where: { status: PENDING }` update if one thread already changed the status to `PAID`. Treated as an idempotent skip.

---

## 🔀 Dynamic Routing & Priority Step Architecture

The `PaymentGatewayRoute` table decouples the payment orchestration layer from static gateway providers. Routes are mapped by `(countryCode, gateway)` with amount guards (`minAmount`, `maxAmount`), an availability kill-switch (`enabled`), and a **contiguous ordinal priority step number** (`1, 2, 3, ... N`).

```mermaid
flowchart TD
    subgraph Callers["Authorized Callers (Admin OIDC + @RequireAdminTotp)"]
        Admin["Human Administrator<br/>(Dashboard / Swagger UI)"]
        Monitor["Autonomous Monitor / Balancer<br/>(Real-Time Success Rates)"]
    end

    subgraph API["Administrative Surface (/api/v1/admin/payments/routes)"]
        Ctrl["PaymentRoutesAdminController"]
        Svc["PaymentRoutesService"]
    end

    subgraph Routing["Routing & Re-ranking Engine"]
        Tx["Atomic Re-ranking Transaction"]
        Table[("PaymentGatewayRoute<br/>(countryCode, gateway, priority, enabled)")]
    end

    Admin -->|CRUD / Reorder / Amount Limits| Ctrl
    Monitor -->|Toggle Kill-Switch / Reorder by Success Rate| Ctrl
    Ctrl --> Svc
    Svc --> Tx
    Tx --> Table
```

### Contiguous Step Numbers vs Arbitrary Rankings

In traditional routing systems, operators often assign arbitrary priority numbers (e.g. `900` or `1000`) to express low priority, leaving random gaps and unpredictable fallback behaviors.

BreathAway enforces **strict, contiguous ordinal step numbers** within each country:

1. **Contiguity Invariant**: Priorities for a country with `N` configured gateways are always strictly `1, 2, ... N`.
2. **Deterministic Fallback & Paired Pricing**: `PaymentsService.resolvePriceAndGateway()` fetches enabled routes (`WHERE countryCode IN (:c, :default) AND enabled = true ORDER BY priority ASC`) alongside `SubscriptionPlanPrice` rows. Regional pricing is used only when an amount-eligible enabled route exists for that country; otherwise checkout falls back cleanly to `'US'` (`USD` pricing + `'US'` gateway route).
3. **Atomic Per-Country Locking & Re-ranking**: All route mutations (`create`, `update`, `toggle`, `reorder`, `delete`) acquire a per-country `pg_advisory_xact_lock` inside `$transaction` and deterministically re-sequence priorities to `1..N`, healing any pre-existing gaps cleanly.
4. **Validation Guard**: Requesting a priority step outside `[1, N]` (or `[1, N + 1]` during route creation) is rejected with `400 Bad Request` (`InvalidPriorityStepException`).

### Dynamic Success-Rate Balancing & Automated Circuit Breaking

The administrative API is designed for dual consumption:

- **Human Administrators**: Provision new country routes, update minimum/maximum amount thresholds, and audit gateway allocations.
- **Autonomous Systems**: An internal monitoring agent tracks moving-window payment conversion rates per provider. If a gateway experiences a surge in bank errors:
  - **Circuit Breaker**: The monitor calls `PATCH /api/v1/admin/payments/routes/:id/toggle` to disable the route (`enabled = false`), instantly shifting live traffic to the Step 2 gateway.
  - **Dynamic Traffic Reordering**: When recovery is detected, the monitor computes new ranks and calls `PUT /api/v1/admin/payments/routes/reorder`, passing an array of route IDs in preferred order.

### Safety Invariants & Boundary Guards

To prevent accidental misconfigurations that could make checkout inaccessible for entire countries or introduce nondeterministic routing collisions, four core business invariants are enforced:

1. **Country Route Minimum (`totalCount >= 1`)**:
   - Deletion of the final gateway for a country is forbidden (`CannotDeleteOnlyGatewayException`).
   - Every supported country must retain at least one configured routing entry.

2. **Active Gateway Guarantee (`enabledCount >= 1`)**:
   - Disabling the last active gateway via `updateRoute`, `toggleRoute`, or creating an initial gateway as disabled is strictly blocked (`CannotDisableOnlyGatewayException`).
   - Ensures users in that country never experience an empty gateway pool.

3. **Strict Amount Boundaries (`minAmount < maxAmount`)**:
   - Setting `minAmount >= maxAmount` is rejected with `InvalidAmountRangeException` (`400 Bad Request`).
   - Prevents impossible filter ranges where no transaction could ever qualify.

4. **Strict Priority Uniqueness & Zero Duplication**:
   - No two gateways for the same country may share a priority step.
   - All shifts are performed in database transactions with automated post-shift uniqueness verification (`verifyUniquePriorities`).
   - Any collision triggers immediate transaction rollback and throws `DuplicatePriorityException` (`409 Conflict`).

---

## 🛡 Security Architecture & Threat Model

| Threat / Attack Vector          | Mitigation Strategy                               | Implementation Detail                                                                                                                                                                                                                           |
| :------------------------------ | :------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Price Tampering in Browser**  | Price omitted from client request entirely        | Client submits only `planId`. Amount is fetched directly from database `SubscriptionPlanPrice` by country code.                                                                                                                                 |
| **Forged Payment Verification** | Server-side HMAC-SHA256 & order binding           | Client callback asserts `order.status === PENDING` and `dto.razorpay_order_id === order.gatewayOrderId` before computing `HMAC-SHA256(order.gatewayOrderId + "\|" + payment_id, secret)` with `crypto.timingSafeEqual`.                         |
| **Timing Side-Channel Attacks** | Constant-time buffer comparison                   | `crypto.timingSafeEqual` prevents attackers from inferring signatures through byte-comparison response latencies.                                                                                                                               |
| **Forged Webhook Delivery**     | Cryptographic payload verification                | `StripeWebhookGuard`, `RazorpayWebhookGuard`, and `CashfreeWebhookGuard` require non-empty trimmed secrets and exact `rawBody` wire bytes (no `JSON.stringify` fallback); Stripe & Cashfree also enforce 300s timestamp replay windows.         |
| **Leaked API Keys**             | Strict separation of public vs secret credentials | Publishable key (`keyId`) or session token (`paymentSessionId`) is sent to frontend; secret keys (`RAZORPAY_KEY_SECRET`, `CASHFREE_SECRET_KEY`, `STRIPE_SECRET_KEY`) are injected into Cloud Run from **GCP Secret Manager** and never exposed. |
| **Replay Attacks**              | Unique database constraints & timestamp guards    | Deduplication on `(gateway, gatewayTransactionId, type)`, `(gateway, gatewayRefundId)`, and `(gateway, gatewayDisputeId)` rejects replayed webhooks.                                                                                            |

---

## ⏱ Background Reconciliation Engine

Even with robust webhooks, edge cases exist in production: Cloud Run cold start timeouts, network hiccups, or dropped webhook events.

The **`PaymentsReconciliationService`** is triggered every 2 minutes by **GCP Cloud Scheduler** via `POST /api/v1/internal/jobs/reconcile-payments` (`MaintenanceController`) as an autonomous safety net:

1. **Stale Threshold (15 minutes)**: Queries up to 50 `PENDING` orders created > 15 minutes ago and polls in concurrent batches of `RECONCILE_CONCURRENCY = 5`.
2. **Gateway Polling First**: Always invokes `fetchOrderStatus(gatewayOrderId)` before expiring an order, ensuring late captures are never misclassified as expired:
   - If `CAPTURED`: resolves the captured payment ID and executes atomic fulfillment (`PAID` + `Transaction` + `PURCHASE` credits + `PAYMENT_CAPTURED` event + `PAYMENT_COMPLETED_EVENT`).
   - If `FAILED` or `CANCELLED`: updates order to `FAILED` + records `PAYMENT_FAILED` event.
   - If still `PENDING` and order age > **60 minutes** (`EXPIRE_AFTER_MINUTES`): marks order `EXPIRED` + records `PAYMENT_EXPIRED` event.
3. **Hard Expiry Ceiling (120 minutes)**: If gateway polling fails repeatedly and order age > **120 minutes** (`HARD_EXPIRE_AFTER_MINUTES`), transitions the order to `EXPIRED` + records `PAYMENT_EXPIRED` event so abandoned orders do not linger indefinitely.
