---
sidebar_position: 21
---

# Payments Module

The `PaymentsModule` orchestrates provider-agnostic payment processing for the web application, managing order creation, client checkout dispatch, server-side signature verification, idempotency tracking, post-payment refund and chargeback lifecycles, lossless order event timelines, and autonomous reconciliation.

> **Operations & Admin Playbook:** For non-technical payment state walkthroughs, refund vs. chargeback evaluation checklists, and step-by-step investigation instructions, see **[Payments, Refunds & Chargebacks (Admin Guide)](../admin/payments.md)**.

---

## 📋 Purpose & Responsibilities

- **Checkout Initialization**: Resolves localized pricing and dynamic provider routes, initiating payment orders at external gateways (`RAZORPAY`, `CASHFREE`, `STRIPE`).
- **Provider Action Dispatch**: Emits a discriminated `action` object (`sdk`, `redirect`, `form_post`) instructing dumb client applications how to render checkout UI without hardcoded gateway logic.
- **Cryptographic Signature Verification**: Validates gateway callbacks using HMAC-SHA256 and constant-time string comparisons (or server-side status confirmation).
- **Atomic Credit Fulfillment**: Coordinates with `TransactionsModule` and `CreditsModule` in a unified database transaction to grant credit balances on successful purchases.
- **Refund & Chargeback Lifecycle (`PaymentLifecycleService`)**: Processes inbound gateway refund, pre-dispute inquiry (`INQUIRY_OPEN` / `INQUIRY_CLOSED`), update/escalation (`UPDATE`), and dispute (`OPEN`, `WON`, `LOST`) webhooks with cumulative-proportional order-scoped credit clawbacks (`CreditSource.REFUND` / `CHARGEBACK`), active-like shortfall voiding using actual debit sums, expiry-aware dispute `WON` restorations (`DISPUTE_REVERSAL`), `PURCHASE` `Transaction.status` synchronization, retryable `503` on `< 24h` `PENDING` orders, and immutable actor-attributed `PaymentOrderEvent` timelines.
- **Admin Traceability & Operations (`PaymentsAdminController`)**: Registered in `AdminModule` (excluded from public Swagger) under `/api/v1/admin/payments` behind Google OIDC — Tier 2 `@RequireAdminTotp('session')` for timeline/dispute reads (`dueBefore` / `disputeType` / `sortBy`) and Tier 3 `@RequireAdminTotp('action')` for manual dispute resolution and hold lifts.
- **Autonomous Reconciliation**: Cloud Scheduler-triggered sweeper (`POST /api/v1/internal/jobs/reconcile-payments`) that inspects stale `PENDING` orders, settles captured transactions, and expires abandoned ones.
- **Decoupled Domain Communication**: Emits `PAYMENT_COMPLETED_EVENT`, `PAYMENT_REFUNDED_EVENT`, `PAYMENT_DISPUTED_EVENT`, and `PAYMENT_DISPUTE_RESOLVED_EVENT` strictly post-commit to drive asynchronous receipt delivery and audit logging.

---

## 🏗 Directory & Component Structure

```
src/modules/payments/
├── application/
│   └── exceptions/
│       ├── cannot-delete-only-gateway.exception.ts # 400: Cannot delete the only route for country
│       ├── cannot-disable-only-gateway.exception.ts # 400: Cannot disable the only active route for country
│       ├── duplicate-priority.exception.ts         # 409: Duplicate priority step in country
│       ├── gateway-not-available.exception.ts      # 503: No active route for country
│       ├── gateway-order-creation.exception.ts     # 502: Upstream provider rejected order
│       ├── invalid-amount-range.exception.ts       # 400: minAmount >= maxAmount
│       ├── invalid-priority-step.exception.ts      # 400: Priority step out of bounds (no 900/1000)
│       ├── invalid-reorder-payload.exception.ts    # 400: Route IDs mismatch for country
│       ├── order-already-paid.exception.ts         # 409: Duplicate fulfillment attempt
│       ├── order-not-found.exception.ts            # 404: Order not found or user mismatch
│       ├── payment-dispute-already-resolved.exception.ts # 409: Dispute already in terminal status
│       ├── payment-dispute-not-found.exception.ts  # 404: Dispute ID not found
│       ├── payment-order-not-ready.exception.ts    # 503: Recent PENDING order; retry webhook
│       ├── route-already-exists.exception.ts       # 409: Route exists for [country, gateway]
│       ├── route-not-found.exception.ts            # 404: Route ID not found
│       └── index.ts                                # Barrel export
├── constants/
│   ├── payments-throttle.constants.ts             # Multi-tier @Throttle configurations
│   └── index.ts
├── dto/
│   ├── request/
│   │   ├── create-order.request.dto.ts            # Body: { planId }
│   │   ├── create-payment-route.request.dto.ts    # Body: { countryCode, gateway, priority, ... }
│   │   ├── lift-dispute-hold.request.dto.ts       # Body: { reason }
│   │   ├── list-payment-disputes-query.request.dto.ts # Query: { page, limit, status, disputeType, gateway, userId, paymentOrderId, dueBefore, sortBy }
│   │   ├── list-payment-routes-query.request.dto.ts # Query: { countryCode, enabled, gateway }
│   │   ├── reorder-payment-routes.request.dto.ts  # Body: { countryCode, routeIds: [...] }
│   │   ├── resolve-payment-dispute.request.dto.ts # Body: { outcome, reason, gatewayNote?, restoreAccountHold? }
│   │   ├── update-payment-route.request.dto.ts    # Body: { priority, enabled, minAmount, ... }
│   │   └── verify-order.request.dto.ts            # Body: { razorpay_order_id, ... }
│   ├── response/
│   │   ├── create-order.response.dto.ts           # Response: { orderId, provider, action }
│   │   ├── order-status.response.dto.ts           # Response: { status, creditsGranted }
│   │   ├── payment-dispute.response.dto.ts        # Response: { id, paymentOrderId, status, creditsRevoked, ... }
│   │   ├── payment-order-timeline.response.dto.ts # Response: { order, refunds, disputes, events }
│   │   └── payment-route.response.dto.ts          # Response: { id, countryCode, gateway, priority, ... }
│   └── index.ts                                   # Barrel export
├── events/
│   ├── payment-completed.event.ts                 # Post-commit fulfillment event
│   ├── payment-dispute-opened.event.ts            # Post-commit dispute OPEN event
│   ├── payment-dispute-resolved.event.ts          # Post-commit dispute WON/LOST event
│   ├── payment-refunded.event.ts                  # Post-commit refund event
│   └── index.ts
├── gateways/
│   ├── cashfree/
│   │   └── cashfree.gateway.ts                    # Cashfree Node PG SDK implementation
│   ├── payment-gateway.interface.ts               # Core PaymentGatewayAdapter contract
│   ├── razorpay/
│   │   └── razorpay.gateway.ts                    # Razorpay Node SDK implementation
│   ├── stripe/
│   │   └── stripe.gateway.ts                      # Stripe Node SDK (Embedded Checkout)
│   └── index.ts
├── tests/
│   ├── cashfree.gateway.spec.ts                   # Cashfree adapter & session creation tests
│   ├── payment-lifecycle.service.spec.ts          # Refunds, disputes, like voiding/restoration & timelines
│   ├── payment-routes-admin.controller.spec.ts    # Route management controller tests
│   ├── payment-routes.service.spec.ts             # Route CRUD, re-ranking & validation tests
│   ├── payments-admin.controller.spec.ts          # Admin timeline & dispute listing controller tests
│   ├── payments.controller.spec.ts                # HTTP endpoint & controller unit tests
│   ├── payments.service.spec.ts                   # Core business logic & transaction tests
│   ├── payments.reconciliation.spec.ts            # Cloud Scheduler polling & stale order sweep tests
│   ├── razorpay.gateway.spec.ts                   # Gateway adapter & signature tests
│   └── stripe.gateway.spec.ts                     # Stripe Embedded Checkout & webhook event tests
├── utils/
│   └── currency-units.utils.ts                    # Shared 0-/3-decimal scaling & gateway currency guards
├── payment-lifecycle.service.ts                   # Refunds, inquiries, chargebacks, admin overrides & timeline service
├── payment-routes-admin.controller.ts             # Admin REST controller for route administration
├── payment-routes.service.ts                      # Route management & atomic priority engine
├── payments-admin.controller.ts                   # Admin REST controller for timelines & disputes (mounted in AdminModule)
├── payments.controller.ts                         # REST controller exposing public endpoints
├── payments.service.ts                            # Core fulfillment & order orchestration
├── payments.reconciliation.ts                     # Cloud Scheduler reconciliation engine
└── payments.module.ts                             # NestJS feature module configuration
```

---

## ⚙️ Managed Enums

The payments engine uses standard Prisma schema enums to ensure strict type safety across database operations, DTOs, and controllers:

### 1. PaymentOrderStatus

Tracks the lifecycle state of a payment order:

- **`PENDING`**: Initial order created at the gateway, waiting for customer payment.
- **`PAID`**: Payment captured and verified; credits granted to user account.
- **`FAILED`**: Payment failed, declined, or cancelled by the user.
- **`EXPIRED`**: Order was not completed within the reconciliation expiry window (60-minute soft expiry / 120-minute hard ceiling).
- **`PARTIALLY_REFUNDED`**: One or more partial refunds processed (`0 < cumulativeRefunds < order.amount`).
- **`REFUNDED`**: Cumulative refunded amount reached or exceeded `order.amount`.
- **`DISPUTED`**: An active customer chargeback / dispute (`DisputeStatus.OPEN`) is underway.
- **`CHARGED_BACK`**: BreathAway lost a payment dispute (`DisputeStatus.LOST`).

### 2. DisputeStatus & DisputeType

Uses BreathAway's business perspective consistently in both database rows and Admin APIs:

- **`DisputeStatus`**: `OPEN` (under review), `WON` (BreathAway won), `LOST` (BreathAway lost; includes Cashfree `DISPUTE_MERCHANT_ACCEPTED`), `CLOSED` (closed pre-dispute inquiry). `WON`, `LOST`, and `CLOSED` are immutable terminal states.
- **`DisputeType`**: `INQUIRY` (pre-dispute warning/retrieval; ops alert only), `CHARGEBACK`, `PRE_ARBITRATION`, `ARBITRATION`.

### 3. PaymentOrderEventType & Actor Attribution

Append-only audit trail milestones persisted in `PaymentOrderEvent` (each row records `actorType`: `WEBHOOK` | `SYSTEM` | `ADMIN` and optional `actorId`):

`ORDER_CREATED`, `PAYMENT_CAPTURED`, `PAYMENT_FAILED`, `PAYMENT_EXPIRED`, `REFUND_PROCESSED`, `INQUIRY_OPENED`, `INQUIRY_CLOSED`, `DISPUTE_OPENED`, `DISPUTE_UPDATED`, `CREDITS_REVOKED`, `LIKES_VOIDED`, `LIKES_RESTORED`, `ACCOUNT_SUSPENDED`, `DISPUTE_WON`, `DISPUTE_LOST`, `ADMIN_DISPUTE_RESOLVED`, `CREDITS_RESTORED`, `CREDITS_ADJUSTED`, `ACCOUNT_RESTORED`, `ADMIN_HOLD_LIFTED`.

### 4. PaymentGateway

Supported gateway providers:

- **`RAZORPAY`**: Primary web checkout adapter for Indian and international cards/UPI.
- **`CASHFREE`**: Alternative Indian checkout provider for cards/UPI/NetBanking (Cashfree PG v2).
- **`STRIPE`**: Stripe Embedded Checkout (`ui_mode: 'embedded_page'`) for Indian (`INR`) and international (`USD`, `EUR`, etc.) payments.
- **`DECENTRO`**: Direct bank UPI collection gateway (planned).
- **`EASEBUZZ`**: Alternate Indian merchant aggregator (planned).
- **`REVENUECAT`**: Mobile in-app purchase aggregator (iOS App Store / Google Play).

---

## 🔌 REST API Specification

### 1. Create Payment Order

Initializes a payment order for the requested subscription plan. The backend determines the country, pricing, and gateway provider.

- **Endpoint**: `POST /api/v1/payments/orders`
- **Authentication**: Bearer JWT (Authenticated User)
- **Headers**:
  - `X-Forwarded-For`: _(Optional)_ Client IP used for geographic fallback lookup if user country is missing.

#### Request Body (`CreateOrderRequestDto`)

```json
{
  "planId": "01J8VXYZ1234ABCDEFGHJKMNPQ"
}
```

> **Security Note**: The request body deliberately excludes currency and amount. The backend queries `SubscriptionPlanPrice` by country code to calculate the payable amount server-side.

#### Response Body (`CreateOrderResponseDto`)

**Razorpay Example:**

```json
{
  "orderId": "01J90ABC1234DEF5678GHI90JK",
  "provider": "RAZORPAY",
  "status": "PENDING",
  "amount": 49900,
  "currency": "INR",
  "action": {
    "type": "sdk",
    "keyId": "rzp_test_1234567890",
    "gatewayOrderId": "order_PZzFNjKiHwPLnZ",
    "prefill": {
      "name": "Jane",
      "contact": "+919876543210"
    }
  }
}
```

**Cashfree Example:**

```json
{
  "orderId": "01J90ABC1234DEF5678GHI90JK",
  "provider": "CASHFREE",
  "status": "PENDING",
  "amount": 49900,
  "currency": "INR",
  "action": {
    "type": "sdk",
    "gatewayOrderId": "order_1234567890",
    "paymentSessionId": "session_G39G4qQ7w_Q8bWbA9w..."
  }
}
```

**Stripe Embedded Checkout Example:**

```json
{
  "orderId": "01J90ABC1234DEF5678GHI90JK",
  "provider": "STRIPE",
  "status": "PENDING",
  "amount": 999,
  "currency": "USD",
  "action": {
    "type": "sdk",
    "keyId": "pk_test_51...",
    "gatewayOrderId": "cs_test_a1b2c3...",
    "clientSecret": "cs_test_a1b2c3..._secret_xyz...",
    "prefill": {
      "name": "Jane",
      "contact": "+14155551234"
    }
  }
}
```

---

### 2. Get Order Status (Polling)

Returns the current status of an order. The web app polls this endpoint after the gateway modal closes (recommended: **every 3–5 seconds**) and proceeds only when `status === "PAID"`.

- **Endpoint**: `GET /api/v1/payments/orders/:orderId`
- **Authentication**: Bearer JWT (Owner verification: returns 404 if order does not belong to user)
- **Self-Heal Fallback**: If the order is still `PENDING` and more than **15 seconds** have elapsed since creation or the last poll check (`SELF_HEAL_COOLDOWN_SECONDS = 15`), the service atomically claims the cooldown window via `updateMany` and polls the gateway's `fetchOrderStatus` API:
  - **`CAPTURED`**: Resolves the captured gateway payment ID and atomically fulfills the order (`PAID`, `Transaction`, credits, and `PAYMENT_COMPLETED_EVENT`). (`AUTHORIZED` payments are not fulfilled until captured.)
  - **`FAILED` / `CANCELLED`**: Marks the order `FAILED`.
  - **Concurrent webhook race**: If the atomic claim fails (`count === 0`), re-reads the latest DB status so an already-settled order is returned immediately.
  - **Gateway error**: Logs a warning and safely returns `PENDING` without failing the poll request.

#### Response Body (`OrderStatusResponseDto`)

```json
{
  "status": "PAID",
  "creditsGranted": 10
}
```

---

### 3. Verify Payment (Client-Side Callback)

Submits payment completion to trigger immediate verification and fulfillment:

- **For Razorpay**: Submits the signature payload returned by Razorpay checkout SDK (`razorpay_payment_id`, `razorpay_order_id`, `razorpay_signature`). `PaymentsService.verifyPayment` rejects non-`PENDING` orders (`400 Bad Request`) and asserts `dto.razorpay_order_id === order.gatewayOrderId` (`401 Unauthorized` on mismatch) before verifying the HMAC-SHA256 signature against `order.gatewayOrderId`.
- **For Cashfree and Stripe**: Submits an empty JSON body `{}` (the backend queries Cashfree/Stripe server status directly via `fetchOrderStatus` and resolves the captured transaction ID via `fetchCapturedPaymentId`).

- **Endpoint**: `POST /api/v1/payments/orders/:orderId/verify`
- **Authentication**: Bearer JWT

#### Request Body (`VerifyOrderRequestDto`)

**For Razorpay:**

```json
{
  "razorpay_order_id": "order_PZzFNjKiHwPLnZ",
  "razorpay_payment_id": "pay_PZzFNjKiHwPLnZ",
  "razorpay_signature": "a1b2c3d4e5f67890abcdef1234567890abcdef12"
}
```

**For Cashfree / Stripe:**

```json
{}
```

#### Response Body (`VerifyOrderResponseDto`)

```json
{
  "status": "PAID",
  "creditsGranted": 10
}
```

---

## 🛡️ Administrative & Dynamic Routing API

The administrative surface (`/api/v1/admin/payments/routes`) allows human administrators and autonomous health-monitoring systems to manage gateway configurations, amount limits, kill-switches, and step-based priorities in real time.

All administrative endpoints are protected by **Google Cloud OIDC Authentication** (`AdminOidcAuthGuard`, `@SkipClientIdentity()`, `@ApiBearerAuth('gcp-oidc')`). Human route mutations (`POST`, `PATCH`, `PATCH /toggle`, `PUT /reorder`, `DELETE`) additionally enforce `@RequireAdminTotp('action')` (`x-admin-totp` header); read endpoints remain Tier 1 OIDC-only. _(When autonomous health balancers are introduced later, they should use dedicated service-account endpoints guarded by `GcpOidcAuthGuard`.)_

### 1. Priority Step Architecture (Strict Ordinal Ranking)

Rather than assigning arbitrary numbers (such as `900` or `1000`), gateway preference within a country is defined strictly by **contiguous ordinal step numbers**: `1, 2, 3, ... N`.

- **Step 1** is the primary preferred gateway tried first by `PaymentsService.selectGateway()`.
- **Step 2** is the immediate fallback if Step 1 is disabled or outside transaction amount limits.
- When creating or modifying a route, assigning it to Step `K` automatically shifts adjacent routes in an atomic database transaction.
- Out-of-bounds priority numbers (e.g. passing `900` when only 3 routes exist) are rejected with `400 Bad Request` (`InvalidPriorityStepException`).

### 2. Dual-Caller Operational Models

1. **Human Administrators**:
   - Create and configure new routes for expansion countries.
   - Adjust `minAmount` / `maxAmount` bounds (e.g., reserving UPI gateways for microtransactions).
   - Reorder priority ranks via admin drag-and-drop interfaces.
2. **Autonomous Health & Success-Rate Balancers**:
   - Internal background workers monitoring gateway error rates can invoke `PATCH /toggle` to immediately isolate failing gateways.
   - Workers periodically compute country-level conversion rates and submit a ranked array to `PUT /reorder` to optimize traffic dynamically.

### 3. Administrative Endpoints

#### A. Create Route (`POST /api/v1/admin/payments/routes`)

Provisions a new gateway for a country. If `priority` is omitted, it defaults to the next step (`N + 1`).

```http
POST /api/v1/admin/payments/routes
Authorization: Bearer <google_oidc_identity_token>
x-admin-totp: <6-digit-code>
Content-Type: application/json

{
  "countryCode": "IN",
  "gateway": "CASHFREE",
  "priority": 2,
  "enabled": true,
  "minAmount": 100,
  "maxAmount": 500000
}
```

#### B. List Routes (`GET /api/v1/admin/payments/routes`)

Lists all configured routes ordered by `countryCode ASC, priority ASC`. Supports query filters: `?countryCode=IN&enabled=true&gateway=RAZORPAY`.

```json
[
  {
    "id": "01J8VXYZ1234ABCDEFGHJKMNPQ",
    "countryCode": "IN",
    "gateway": "RAZORPAY",
    "priority": 1,
    "enabled": true,
    "minAmount": null,
    "maxAmount": null,
    "createdAt": "2026-09-27T00:00:00.000Z",
    "updatedAt": "2026-09-27T00:00:00.000Z"
  },
  {
    "id": "01J8VXYZ5678ABCDEFGHJKMNPR",
    "countryCode": "IN",
    "gateway": "CASHFREE",
    "priority": 2,
    "enabled": true,
    "minAmount": 100,
    "maxAmount": 500000,
    "createdAt": "2026-09-27T00:00:00.000Z",
    "updatedAt": "2026-09-27T00:00:00.000Z"
  }
]
```

#### C. Batch Reorder Steps (`PUT /api/v1/admin/payments/routes/reorder`)

Atomically re-ranks priority steps for all routes of a country. Index 0 becomes Step 1, Index 1 becomes Step 2, etc.

```http
PUT /api/v1/admin/payments/routes/reorder
Authorization: Bearer <google_oidc_identity_token>
x-admin-totp: <6-digit-code>
Content-Type: application/json

{
  "countryCode": "IN",
  "routeIds": [
    "01J8VXYZ5678ABCDEFGHJKMNPR",
    "01J8VXYZ1234ABCDEFGHJKMNPQ"
  ]
}
```

#### D. Update Route (`PATCH /api/v1/admin/payments/routes/:id`)

Updates amount limits, enabled status, or shifts priority step.

```http
PATCH /api/v1/admin/payments/routes/01J8VXYZ1234ABCDEFGHJKMNPQ
Authorization: Bearer <google_oidc_identity_token>
x-admin-totp: <6-digit-code>
Content-Type: application/json

{
  "priority": 1,
  "minAmount": 500,
  "maxAmount": 200000
}
```

#### E. Toggle Enabled (Circuit Breaker) (`PATCH /api/v1/admin/payments/routes/:id/toggle`)

Single-click or automated toggle of gateway availability.

#### F. Delete Route (`DELETE /api/v1/admin/payments/routes/:id`)

Removes a route and automatically compacts remaining priority steps for that country.

---

### 🛡️ Strict Route Invariants & Business Rules

The Payment Gateway Route engine enforces 4 strict business rules across all administrative operations (`create`, `update`, `toggle`, `delete`, and `reorder`):

1. **Cannot Delete the Only Gateway for a Country** (`CannotDeleteOnlyGatewayException` → `400 Bad Request`):
   - Every supported country must retain at least one configured gateway route.
   - Deletion is blocked whenever `totalCount <= 1` for that country.

2. **Cannot Disable the Only Active Gateway for a Country** (`CannotDisableOnlyGatewayException` → `400 Bad Request`):
   - A country must never be left in an un-payable state with 0 enabled routes.
   - Creating the initial gateway for a country with `enabled: false` is blocked.
   - Disabling the last active gateway via `PATCH /:id` (`enabled: false`) or `PATCH /:id/toggle` is blocked whenever `enabledCount <= 1`.
   - Toggling an already disabled gateway back to `enabled: true` is always permitted.

3. **Strict Amount Range Constraint (`minAmount < maxAmount`)** (`InvalidAmountRangeException` → `400 Bad Request`):
   - When both boundaries are present, `minAmount` must be strictly less than `maxAmount`.
   - Any payload where `minAmount >= maxAmount` is rejected.

4. **Strict Priority Separation & Uniqueness** (`DuplicatePriorityException` → `409 Conflict`):
   - No two gateways for the same country can share a priority step.
   - Priority steps are strictly contiguous `1, 2, ... N`.
   - All mutating operations (`create`, `update`, `toggle`, `reorder`, `delete`) acquire a per-country PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`), re-sequence surrounding priorities contiguously inside `$transaction` (healing any pre-existing gaps), and verify post-shift uniqueness.

---

## 🔄 Internal Module Flow

The following sequence illustrates the internal method invocations within `PaymentsModule` during order creation:

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client Application
    participant Ctrl as PaymentsController
    participant Svc as PaymentsService
    participant Geo as IpGeolocationService
    participant Prisma as PrismaService
    participant Gateway as RazorpayGateway

    Client ->> Ctrl: POST /payments/orders { planId }
    Ctrl ->> Svc: createOrder(userId, { planId }, clientIp)
    activate Svc

    Svc ->> Prisma: Query User for existing countryCode
    alt User countryCode missing
        Svc ->> Geo: getCountryCodeByIp(clientIp)
        Geo -->> Svc: Resolved countryCode (e.g., "IN", "SG", or fallback "US")
    end

    Svc ->> Prisma: loadActivePlan(planId) [where status: ACTIVE]
    Svc ->> Prisma: resolvePriceAndGateway(planId, countryCode)
    Note over Svc,Prisma: Parallel queries for [countryCode, US] prices & enabled routes.<br/>Uses country price only if an amount-eligible enabled route also exists; else US (USD).
    Svc ->> Gateway: createOrder({ amount, currency, receipt, userName })
    Gateway -->> Svc: GatewayOrderResult { gatewayOrderId, action }

    Svc ->> Prisma: paymentOrder.create(data: { userId, planId, amount, originalAmount, discountAmount, currency, countryCode, gateway, status: PENDING })
    Svc -->> Ctrl: CreateOrderResponseDto
    deactivate Svc
    Ctrl -->> Client: 201 Created { orderId, provider, status, action }
```

### 🛡️ The Graceful Checkout Fallback Matrix

To guarantee maximum checkout conversion and prevent currency/gateway mismatches across international regions:

1. **Country Resolution Fallback**:
   - Priority 1: User's profile `countryCode` (from verified phone registration).
   - Priority 2: Public client IP geolocation via `IpGeolocationService` (IPinfo Lite, Redis-cached for 30 days with 5-minute negative caching).
   - Priority 3: System-level fallback to `DEFAULT_COUNTRY_CODE` (`'US'`).

2. **Paired Price & Gateway Selection (`resolvePriceAndGateway`)**:
   - `resolvePriceAndGateway()` fetches both `SubscriptionPlanPrice` rows and enabled `PaymentGatewayRoute` rows for `[candidateCountryCode, defaultCountryCode]` in two parallel queries.
   - Regional pricing (`candidateCountryCode`) is used **only** when **both** an explicit `SubscriptionPlanPrice` row exists for that country **and** an enabled `PaymentGatewayRoute` matches the computed payable amount (`minAmount <= amount <= maxAmount`).
   - If either the regional price or an eligible regional route is missing (for example, a user in `SG` when `SG` has pricing configured but no active `SG` route, or vice versa), checkout cleanly falls back to `DEFAULT_COUNTRY_CODE` (`'US'`) for **both** pricing (`USD`) and gateway routing (`US` routes) — never charging a local currency against a `US` gateway or `USD` against a mismatched regional route.

3. **Financial Snapshot & Non-Repudiation**:
   - When creating `PaymentOrder`, the backend freezes three monetary figures in integer smallest currency units (paise/cents):
     - `amount`: Final net payable amount submitted to the payment gateway.
     - `originalAmount`: Regular retail anchor price.
     - `discountAmount`: Promotional savings (`originalAmount - amount`).
   - This permanent record guarantees ledger reconciliation and accounting transparency even if marketing changes the plan price later.
   - `PaymentOrder` is optimized with composite index `@@index([status, createdAt])` alongside `@@unique([gateway, gatewayOrderId])`, ensuring `PaymentReconciliationService` sweeps stale `PENDING` orders with high efficiency without table scans.

4. **Cryptographically Secure Receipt Identifiers (CSPRNG)**:
   - Gateway order receipts are generated using Node's `crypto.randomBytes(8)` (`rcpt_<timestamp_ms>_<16_hex_chars>`).
   - With 64 bits of entropy ($2^{64} \approx 1.84 \times 10^{19}$ combinations per millisecond), this eliminates predictable pseudo-random sequences (`Math.random()`) and guarantees collision-free tracking.
   - Total length is 35 characters, strictly adhering to Razorpay's 40-character maximum and Cashfree's 50-character maximum receipt constraints.

---

## 🔌 The Gateway Adapter Pattern

The `PaymentsModule` interacts with external payment gateways exclusively through the **`PaymentGatewayAdapter`** interface. This prevents vendor lock-in and makes adding new gateways straightforward.

### Adapter Interface Contract

```typescript
export interface PaymentGatewayAdapter {
  /** Gateway identifier corresponding to Prisma PaymentGateway enum. */
  readonly gateway: PaymentGateway;

  /** Initializes an order with the external provider. */
  createOrder(params: GatewayCreateOrderParams): Promise<GatewayOrderResult>;

  /** Polls current order status (used by reconciliation cron). */
  fetchOrderStatus(gatewayOrderId: string): Promise<GatewayOrderStatus>;

  /** Verifies checkout signature returned to browser. */
  verifySignature(params: GatewayVerifyParams): boolean;

  /** Fetches captured payment ID for reconciliation deduplication. */
  fetchCapturedPaymentId?(gatewayOrderId: string): Promise<string | null>;
}
```

### Checkout Action Shapes (`PaymentActionDto`)

The frontend branches solely on `action.type`, keeping checkout UI decoupled:

| Action Type     | Typical Gateways           | Frontend Handling                                                | Action Payload Fields                                                    |
| :-------------- | :------------------------- | :--------------------------------------------------------------- | :----------------------------------------------------------------------- |
| **`sdk`**       | Razorpay, Cashfree, Stripe | Opens client SDK / Embedded Checkout using key or session secret | `keyId`, `gatewayOrderId`, `prefill`, `paymentSessionId`, `clientSecret` |
| **`redirect`**  | Decentro, UPI Intent       | Redirects browser window to hosted checkout                      | `url`                                                                    |
| **`form_post`** | NetBanking / Legacy Bank   | Injects and submits a hidden HTML form                           | `url`, `fields: Record<string, string>`                                  |

---

## 📡 Decoupled Domain Events

In accordance with system-wide architectural rules, `PaymentsService` **never** imports `NotificationsModule` directly.

Upon committing fulfillment in the database, `PaymentsService` emits a `PAYMENT_COMPLETED_EVENT`:

```typescript
this.eventEmitter.emit(
  PAYMENT_COMPLETED_EVENT,
  new PaymentCompletedEvent(
    order.userId,
    order.id,
    creditsGranted,
    order.amount,
    order.currency,
  ),
);
```

In addition to `PAYMENT_COMPLETED_EVENT`, `PaymentLifecycleService` emits three post-commit lifecycle domain events via `enqueuePostCommit(tx, ...)`:

- **`PAYMENT_REFUNDED_EVENT`** (`PaymentRefundedEvent`): Fired after `processRefund` commits a `PaymentRefund` and `REFUND` transaction (`userId`, `orderId`, `refundId`, `refundTransactionId`, `amount`, `currency`, `creditsRevoked`, `isFullRefund`). Consumed by `NotificationEventsListener` (Email + Push receipt).
- **`PAYMENT_DISPUTED_EVENT`** (`PaymentDisputedEvent`): Fired after an inquiry or formal dispute is opened or escalated (`userId`, `orderId`, `disputeId`, `gatewayDisputeId`, `amount`, `currency`, `creditsRevoked`, `likesVoidedCount`, `matchesVoidedCount`, `accountHeld`, `disputeType`, `respondBy`, `affectedCounterpartUserIds`). Consumed by `NotificationEventsListener` (ops alert log `PAYMENT_DISPUTE_OPS_ALERT` for all; account-hold Email + neutral counterpart Push only for formal chargebacks).
- **`PAYMENT_DISPUTE_RESOLVED_EVENT`** (`PaymentDisputeResolvedEvent`): Fired when a dispute closes as `WON` or `LOST` (`userId`, `orderId`, `disputeId`, `status`, `creditsRestored`, `likesRestoredCount`, `matchesRestoredCount`, `accountRestored`). Consumed by `NotificationEventsListener` (Email resolution notice).

The centralized `NotificationEventsListener` (`src/modules/notifications/listeners/notification-events.listener.ts`) listens asynchronously to `PAYMENT_COMPLETED_EVENT`:

```typescript
@OnEvent(PAYMENT_COMPLETED_EVENT, { async: true })
async handlePaymentCompleted(event: PaymentCompletedEvent): Promise<void> {
  // Dispatches payment confirmation email and in-app notification
}
```

---

## ⚖️ Post-Payment Lifecycle: Refunds, Inquiries, Disputes & Traceability (`PaymentLifecycleService`)

Post-purchase financial movements are orchestrated by `PaymentLifecycleService` (`src/modules/payments/payment-lifecycle.service.ts`) inside `runInTransactionWithPostCommit`, performing a lightweight pre-lock lookup via `TransactionsService.findOrderIdByGatewayPayment()` and locking the parent `PaymentOrder` row via the shared `lockPaymentOrderForUpdate(tx, orderId)` helper (`SELECT id FROM "PaymentOrder" WHERE id = ... FOR UPDATE`) to serialize concurrent webhook deliveries. Monetary helpers in `currency-units.utils.ts` expose `SmallestUnitAmount` and `MajorUnitAmount` branded types to prevent unit mixing.

### 1. Refunds (`processRefund`)

- **Input, Pending Guard & Idempotency**: Rejects non-positive amounts (`amount <= 0`). Throws retryable `PaymentOrderNotReadyException` (`503`) if the matched order is `< 24h` old and still `PENDING`. Deduplicates by `(gateway, gatewayRefundId)` on `PaymentRefund` (handling `P2002` safely) and records `refundType` (`MERCHANT_INITIATED` | `AUTOMATIC`), `gatewayStatus`, `acquirerRef` (ARN/UTR), and a `TransactionType.REFUND` row (`amount` via `internalAmountToMajorDecimal` to preserve 3 decimals).
- **Cumulative Proportional Order-Scoped Clawback**: Computes `targetCumulativeRevoked = isFullRefund ? creditsGranted : Math.floor(creditsGranted * (cumulativeRefunded / order.amount))` and revokes `targetCumulativeRevoked - alreadyRevoked` (eliminating per-refund rounding loss), scoped to `purchaseTransactionId` via `CreditsService.revokeCreditsForPaymentEvent(..., CreditSource.REFUND)` so unrelated newer purchases are never drained.
- **Double-Clawback Prevention**: Skips credit clawback if the order already has an `OPEN` or `LOST` dispute (e.g., Stripe auto-emitting `charge.refunded` on a lost dispute).
- **No Punitive Side Effects & Audit**: Refunds never void likes, dissolve matches, or suspend the user account. Emits `AuditActionType.PAYMENT_REFUNDED` once post-commit and syncs original `PURCHASE` `Transaction.status = REFUNDED` on full refund.
- **Order Status**: Transitions `PAID` / `PARTIALLY_REFUNDED` -> `PARTIALLY_REFUNDED` until cumulative refunded amount reaches `order.amount` (`REFUNDED`). If currently `DISPUTED` or `CHARGED_BACK`, primary order status stays locked to the dispute state.

### 2. Customer Chargebacks, Inquiries & Disputes (`processDispute`)

Supports `'INQUIRY_OPEN'`, `'INQUIRY_CLOSED'`, `'UPDATE'`, `'OPEN'`, `'WON'` (BreathAway won), and `'LOST'` (BreathAway lost):

- **`INQUIRY_OPEN` / `INQUIRY_CLOSED` (`handleInquiryOpened` / `handleInquiryClosed`)**: Records pre-dispute retrieval requests (`DisputeType.INQUIRY`, `respondBy`, `gatewayStatus`, `paymentMethod`) with zero hold, zero credit clawback, and zero like/match voiding; emits `PAYMENT_DISPUTE_OPS_ALERT` log and `INQUIRY_OPENED` / `INQUIRY_CLOSED` events. Closes cleanly to `DisputeStatus.CLOSED`.
- **`UPDATE` (`handleDisputeUpdated`)**: Updates `gatewayStatus`, `paymentMethod`, and `respondBy` on active disputes/inquiries, logging `DISPUTE_UPDATED`. If an `INQUIRY` escalates into a formal `CHARGEBACK`, atomically runs the shared `executeChargebackClawbackAndHoldTx` and `recordChargebackClawbackEventsTx` path once (emitting `DISPUTE_OPENED`, `CREDITS_REVOKED`, `LIKES_VOIDED`, and `ACCOUNT_SUSPENDED` timeline events identically to `handleDisputeOpened`).
- **`OPEN` (`handleDisputeOpened`)**:
  1. Deduplicates by `(gateway, gatewayDisputeId)` on `PaymentDispute` and creates a `TransactionType.CHARGEBACK` record. Throws retryable `503` on `< 24h` `PENDING` orders.
  2. Transitions `PaymentOrder.status` -> `DISPUTED` and marks original `PURCHASE` `Transaction.status` -> `DISPUTED`.
  3. Revokes unspent credits via `CreditsService.revokeCreditsForPaymentEvent(..., CreditSource.CHARGEBACK)` up to the order's remaining un-revoked credits.
  4. **Active-Like Shortfall Voiding**: Scans reverse-chronological `LIKE_USAGE` entries (`candidateVoidLikes`), skips already-inactive likes, sums actual debited amounts until `shortfall` is covered, batch-marks matching active likes (`status IN [PENDING, MATCHED] AND deletedAt IS NULL`) as `VOIDED`, dissolves linked active `Match` rows (`UNMATCHED`, `deletedAt = now`, counterpart like `VOIDED` with neutral notification and counterpart `LIKE_VOIDED` audit log), and persists `voidedLikeSnapshots`.
  5. **Temporary Account Hold**: If the user is `ACTIVE` (or suspended without overriding an unrelated moderation hold) and not `BANNED`, updates `User.status = SUSPENDED` (`statusReason: 'Payment dispute opened (<gatewayDisputeId>)'`), revokes all active `UserSession` rows, invalidates Redis JWT cache post-commit, and sends an account-hold email.
- **`WON` / `LOST` (`handleDisputeClosed`)**:
  - **Terminal State Guard**: Strictly rejects close events when `freshDispute.status !== DisputeStatus.OPEN` so stale webhooks never overwrite `WON` / `LOST` / `CLOSED`.
  - **Preserved Payloads**: Merges `{ opened, closed }` sanitized payloads (scrubbing Stripe `evidence`, `customer_name`, `billing_address`, `shipping_address`, `customer_purchase_ip`, `vpa`, `ip_address`, `holder_name`, `card_number`).
  - **Out-of-Order `WON`**: Re-checks `(gateway, gatewayDisputeId)` under lock, inserts terminal `PaymentDispute (WON)` + `DISPUTE_WON` event + `TransactionStatus.FAILED` `CHARGEBACK` row directly without suspending the user, touching likes/credits, depressing `totalNet`, or emitting a misleading `PAYMENT_DISPUTED` audit event.
  - **Normal `OPEN -> WON`**: Restores `creditsRevoked` (`DISPUTE_REVERSAL`), marks `chargebackTransactionId` as `TransactionStatus.FAILED` so won disputes are excluded from `totalChargebacks`, restores `voidedLikeSnapshots` checking `Like.expiresAt` for `PENDING` likes and blocks/active status for matches (falling back to deterministic `<disputeId>:likes` replacement credits if expired/blocked/deleted), emits `LIKE_RESTORED` / `MATCH_RESTORED` audit logs, recalculates `PaymentOrder.status` and `PURCHASE` `Transaction.status`, and lifts `SUSPENDED -> ACTIVE` only when `restoreAccountHold !== false`, `accountHeld === true`, dispute hold reason matches, and zero other `OPEN`/`LOST` disputes remain.
  - **Normal `OPEN -> LOST`**: Transitions `PaymentDispute.status = LOST`, marks `PaymentOrder.status` and original `PURCHASE` `Transaction.status` as `CHARGED_BACK` (if no other `OPEN` dispute remains), and keeps `User.status = SUSPENDED` pending manual review.

### 3. Admin Traceability & Operations Endpoints (`PaymentsAdminController`)

Hosted in `AdminModule` (`src/modules/payments/payments-admin.controller.ts`) under `/api/v1/admin/payments`, requiring `AdminOidcAuthGuard`:

| Method & Path                                               | Step-Up Tier                   | DTO / Filters                                                                                                                          | Purpose                                                                                                                                      |
| :---------------------------------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/admin/payments/orders/:orderId/timeline`       | `@RequireAdminTotp('session')` | `ParseUlidPipe` on `:orderId`                                                                                                          | Returns `order` (`userId` nullable), `refunds` (`refundType`, `acquirerRef`), `disputes`, and actor-attributed `PaymentOrderEvent` timeline. |
| `GET /api/v1/admin/payments/disputes`                       | `@RequireAdminTotp('session')` | `ListPaymentDisputesQueryDto` (`page`, `limit`, `status`, `disputeType`, `gateway`, `userId`, `paymentOrderId`, `dueBefore`, `sortBy`) | Lists paginated `PaymentDispute` records with SLA deadline sorting (`respondBy`).                                                            |
| `POST /api/v1/admin/payments/disputes/:disputeId/resolve`   | `@RequireAdminTotp('action')`  | `ResolvePaymentDisputeRequestDto` -> `ResolvePaymentDisputeResponseDto` (`@SerializeExpose`)                                           | Manually resolves an `OPEN` formal dispute with `ADMIN` attribution and `adminReason` (`400` on `INQUIRY`, `404` missing, `409` terminal).   |
| `POST /api/v1/admin/payments/disputes/:disputeId/lift-hold` | `@RequireAdminTotp('action')`  | `LiftDisputeHoldRequestDto` -> `LiftDisputeHoldResponseDto` (`@SerializeExpose`)                                                       | Restores a dispute-held `SUSPENDED` user (`accountHeld` + dispute `statusReason`) to `ACTIVE` and appends `ADMIN_HOLD_LIFTED` (`ADMIN`).     |

---

## ⚠️ Exception Hierarchy & HTTP Mapping

Domain exceptions in `application/exceptions/` are automatically mapped to standard HTTP response codes via the project's exception filters:

| Domain Exception                             | HTTP Status Code          | Description / Cause                                                                  |
| :------------------------------------------- | :------------------------ | :----------------------------------------------------------------------------------- |
| **`SubscriptionPlanNotFoundException`**      | `404 Not Found`           | The specified `planId` does not exist or has `status: INACTIVE`.                     |
| **`SubscriptionPlanPriceNotFoundException`** | `404 Not Found`           | No localized price is defined for the resolved `countryCode`.                        |
| **`OrderNotFoundException`**                 | `404 Not Found`           | The `orderId` was not found or does not belong to the authenticated user.            |
| **`OrderAlreadyPaidException`**              | `409 Conflict`            | Attempted manual verification on an order that has already been fulfilled.           |
| **`PaymentOrderNotReadyException`**          | `503 Service Unavailable` | Refund/dispute webhook hit a recent (`< 24h`) `PENDING` order; gateway should retry. |
| **`PaymentDisputeNotFoundException`**        | `404 Not Found`           | The referenced `PaymentDispute` ID does not exist.                                   |
| **`PaymentDisputeAlreadyResolvedException`** | `409 Conflict`            | Admin attempted to manually resolve a dispute already in `WON`/`LOST`/`CLOSED`.      |
| **`GatewayNotAvailableException`**           | `503 Service Unavailable` | No active `PaymentGatewayRoute` is configured for the country and amount.            |
| **`GatewayOrderCreationException`**          | `502 Bad Gateway`         | The upstream gateway (e.g. Razorpay, Cashfree) rejected order creation.              |
| **`UnauthorizedException`**                  | `401 Unauthorized`        | Invalid HMAC-SHA256 signature in `POST /verify`.                                     |
| **`RouteNotFoundException`**                 | `404 Not Found`           | The requested payment route ID does not exist.                                       |
| **`RouteAlreadyExistsException`**            | `409 Conflict`            | A route already exists for the given [countryCode, gateway] pair.                    |
| **`InvalidPriorityStepException`**           | `400 Bad Request`         | Priority step is out of bounds (arbitrary values like 900 or 1000).                  |
| **`InvalidAmountRangeException`**            | `400 Bad Request`         | minAmount exceeds maxAmount.                                                         |
| **`InvalidReorderPayloadException`**         | `400 Bad Request`         | routeIds does not match the exact set of routes for the country.                     |

---

## 🛡️ Multi-Tier Rate Limiting

To safeguard upstream payment gateway quotas (Razorpay and Cashfree API limits), prevent database bloat with phantom pending orders, and protect against signature brute-force attacks, the `PaymentsController` enforces strict multi-tier rate limiting:

| Profile                        | Endpoint                                       | Short Tier (1s) | Medium Tier (10s) | Long Tier (60s) | Protection                                                                                |
| :----------------------------- | :--------------------------------------------- | :-------------: | :---------------: | :-------------: | :---------------------------------------------------------------------------------------- |
| **`PAYMENTS_ORDER_THROTTLE`**  | `POST /api/v1/payments/orders`                 |      2 req      |       5 req       |     10 req      | Prevents rapid button clicking, automated order generation, and gateway quota depletion.  |
| **`PAYMENTS_VERIFY_THROTTLE`** | `POST /api/v1/payments/orders/:orderId/verify` |      2 req      |       5 req       |     15 req      | Protects server-side HMAC signature verification against brute-forcing and replay floods. |
| **Global Default**             | `GET /api/v1/payments/orders/:orderId`         |      5 req      |      20 req       |     50 req      | Accommodates client polling while checkout UI is active without dropping status requests. |

---

## 🔑 Environment Configuration

All runtime secrets and parameters are retrieved via NestJS `ConfigService` and validated against `envValidationSchema` (`src/config/env.validation.ts`). When running in `NODE_ENV === 'production'`, all primary payment gateway credentials are strictly **required at startup**, failing fast during container boot if any secret is missing from Secret Manager:

| Variable Name             | Environment    | Description                                                          | Production Requirement   |
| :------------------------ | :------------- | :------------------------------------------------------------------- | :----------------------- |
| `RAZORPAY_KEY_ID`         | Sandbox / Prod | Publishable key surfaced to client SDK.                              | **Required**             |
| `RAZORPAY_KEY_SECRET`     | Sandbox / Prod | Secret key for order creation & signature verification.              | **Required**             |
| `RAZORPAY_WEBHOOK_SECRET` | Sandbox / Prod | Shared secret for validating inbound webhook HMAC.                   | **Required**             |
| `CASHFREE_APP_ID`         | Sandbox / Prod | Cashfree App ID / Client ID for PG orders API.                       | **Required**             |
| `CASHFREE_SECRET_KEY`     | Sandbox / Prod | Cashfree Secret Key for PG API and webhook HMAC verification.        | **Required**             |
| `STRIPE_PUBLISHABLE_KEY`  | Sandbox / Prod | Stripe Publishable Key (`pk_...`) for Embedded Checkout SDK.         | **Required**             |
| `STRIPE_SECRET_KEY`       | Sandbox / Prod | Stripe Restricted/Secret Key (`rk_...` / `sk_...`) for Checkout API. | **Required**             |
| `STRIPE_WEBHOOK_SECRET`   | Sandbox / Prod | Stripe destination signing secret (`whsec_...`) for webhooks.        | **Required**             |
| `DEFAULT_COUNTRY_CODE`    | All            | Fallback ISO-3166-1 alpha-2 code when geolocation or routing fails.  | Optional (default: `US`) |
| `CREDIT_EXPIRY_DAYS`      | All            | Default validity duration for granted credits if plan specifies 0.   | Optional (default: `90`) |

---

## 🧪 Testing & Quality Assurance

The module ships with comprehensive unit tests for all components:

- **`payments.controller.spec.ts`**: Tests controller delegation, parameter mapping, `@ClientIp()` extraction, and response DTO formatting.
- **`payments-admin.controller.spec.ts`**: Tests timeline, dispute listing (including `dueBefore`/`disputeType`/`sortBy`), manual `resolve`, `lift-hold` endpoints, `ClsService` admin hash attribution, and serialization.
- **`payments.service.spec.ts`**: Tests server-side price derivation, IP geolocation resolution, atomic Prisma `$transaction` execution, duplicate event idempotency (P2002/P2025), `ORDER_CREATED` / `PAYMENT_CAPTURED` / `PAYMENT_FAILED` timeline events, and domain event emissions.
- **`payment-lifecycle.service.spec.ts`**: Tests partial/full cumulative proportional refunds, double-clawback dispute protection, pre-dispute inquiries (`INQUIRY_OPEN`/`INQUIRY_CLOSED`), updates/escalations (`UPDATE` including full `CREDITS_REVOKED`/`LIKES_VOIDED`/`ACCOUNT_SUSPENDED` timeline events & PII-free audit metadata), `503` `< 24h` `PENDING` guard, terminal-state guard, chargeback `OPEN`/`WON`/`LOST` transitions (marking provisional `CHARGEBACK` transactions `FAILED` on `WON`), actual-debit active-like shortfall voiding & `Like.expiresAt`-aware restoration, blocked/inactive counterpart fallback credits (`<disputeId>:likes`), repeat-disputer suspension guard, out-of-order `WON`/`LOST`, admin overrides (`resolve` rejecting `INQUIRY` + persisting `adminReason`, `lift-hold` refusing unrelated moderation holds), and lossless actor-attributed timelines.
- **`payments.reconciliation.spec.ts`**: Tests stale order polling (>15 min), auto-expiration of orders (60m soft / 120m hard ceiling), gateway status synchronization, 3-decimal currency precision via `internalAmountToMajorDecimal`, anonymized `userId = null` safety, and concurrent race-condition absorption.
- **`razorpay.gateway.spec.ts`**: Tests Razorpay SDK parameter construction, order translation, HMAC-SHA256 signature verification, and gateway status normalization.
- **`cashfree.gateway.spec.ts`**: Tests Cashfree SDK initialization, `order_meta.return_url` derivation from `APP_URL`, decimal currency translation via `internalAmountToMajorDecimal`, payment session ID generation, order status mapping (`PAID` -> `CAPTURED`), and captured payment ID resolution.
- **`stripe.gateway.spec.ts`**: Tests Stripe Embedded Checkout (`ui_mode: 'embedded_page'`) session creation with `idempotencyKey`, `billing_address_collection: 'required'`, shared zero-/three-decimal currency scaling (`JPY`, `KWD` via `currency-units.utils.ts`), order status mapping, `payment_intent` resolution, and `constructWebhookEvent` signature verification.
- **Cashfree Return Redirect (`order_meta.return_url`)**: `CashfreeGateway.createOrder()` attaches `order_meta.return_url = ${APP_URL}/pay/return?order_id={order_id}` (derived from `APP_URL`, defaulting to `https://breathaway.app/app` with trailing slashes stripped) so hosted/redirect checkouts land on the web return handler.
- **Reconciliation Gateway Polling & 60-Minute Expiry**: `PaymentsReconciliationService` always polls the gateway (`fetchOrderStatus`) before expiring stale `PENDING` orders (even if a cron tick was delayed), preventing a paid order from being prematurely marked `EXPIRED`, with a 60-minute soft expiry and hard-expiry fallback if gateway polling fails.
