---
sidebar_position: 20
---

# Webhooks Module

The `WebhooksModule` receives incoming, automated event payloads dispatched from external partners and payment gateways.

---

## 📋 Purpose & Responsibilities

- **Cryptographic Payload Verification**: Validates signature headers (such as HMAC-SHA256 hashes or secret tokens) using timing-safe comparisons to prevent spoofed or forged webhook requests.
- **Fast Acknowledgment & Idempotency**: Acknowledges valid deliveries promptly with `200 OK`, absorbing duplicates via database unique constraints and idempotent handlers.
- **Provider Event Routing**: Dispatches verified events to specialized handlers (`CashfreePaymentHandler`, `RazorpayPaymentHandler`, `StripePaymentHandler`, `RevenueCatPurchaseHandler`, `MetaWebhookHandler`).

---

## 🔌 Supported Webhook Ingress Endpoints

| Endpoint                                     | Provider    | Guard / Authentication                                | Handled Events                                                                                                                                                                                                                        |
| :------------------------------------------- | :---------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/v1/webhooks/payments/cashfree`    | Cashfree PG | `CashfreeWebhookGuard` (HMAC-SHA256 Base64)           | `PAYMENT_SUCCESS_WEBHOOK`, `ORDER_PAID`, `PAYMENT_FAILED_WEBHOOK`, `PAYMENT_USER_DROPPED_WEBHOOK`, `REFUND_STATUS_WEBHOOK` (`SUCCESS`), `DISPUTE_CREATED`, `DISPUTE_UPDATED`, `DISPUTE_CLOSED` (plus legacy `DISPUTE_STATUS_WEBHOOK`) |
| `POST /api/v1/webhooks/payments/razorpay`    | Razorpay    | `RazorpayWebhookGuard` (HMAC-SHA256 Hex)              | `payment.captured`, `payment.failed` (`payment.authorized` not fulfilled), `refund.processed`, `payment.dispute.{created,under_review,action_required,won,lost,closed}`                                                               |
| `POST /api/v1/webhooks/payments/stripe`      | Stripe      | `StripeWebhookGuard` (`stripe-signature` + rawBody)   | `checkout.session.{completed,async_payment_succeeded,async_payment_failed,expired}`, `charge.refunded` (paginates when `has_more`), `charge.dispute.{created,updated,closed,funds_withdrawn,funds_reinstated}`                        |
| `POST /api/v1/webhooks/revenuecat`           | RevenueCat  | `RevenueCatWebhookGuard` (HMAC-SHA256 rawBody)        | `NON_RENEWING_PURCHASE`, `INITIAL_PURCHASE`, `RENEWAL`, `CANCELLATION` (sandbox rejected in prod)                                                                                                                                     |
| `POST /api/v1/subscriptions/webhooks/apple`  | Apple       | `AppleSubscriptionService` (StoreKit 2 JWS + Root CA) | `SUBSCRIBED`, `DID_RENEW`, `DID_CHANGE_RENEWAL_STATUS`, `EXPIRED`, `REFUND`, `REVOKE`                                                                                                                                                 |
| `POST /api/v1/subscriptions/webhooks/google` | Google Play | `GcpOidcAuthGuard` (Pub/Sub OIDC Bearer Token)        | Google Play RTDN `subscriptionNotification` events (re-verified via Google Play Developer API)                                                                                                                                        |
| `GET /api/v1/webhooks/meta`                  | Meta        | Challenge token verification query                    | Handshake validation (`hub.challenge`)                                                                                                                                                                                                |
| `POST /api/v1/webhooks/meta`                 | Meta        | `MetaWebhookGuard` (HMAC-SHA256 X-Hub-Signature-256)  | Inbound WhatsApp & Instagram messaging events (including message echo filtering)                                                                                                                                                      |

---

## 🛡️ Meta Webhook Ingress & Cryptographic Hardening

The `MetaWebhookGuard` enforces authentication on all inbound webhooks from Meta (Instagram and WhatsApp messaging):

### 1. Cryptographic Validation

- **HMAC-SHA256 Header**: Meta signs payloads using the app secret and passes the digest in the `X-Hub-Signature-256` header (formatted as `sha256=<hex_digest>`).
- **Timing-Safe Equality**: Compares the expected HMAC buffer with the received signature buffer using `crypto.timingSafeEqual` to prevent timing side-channel attacks.
- **Secret & Header Trimming**: Automatically trims leading and trailing whitespace/newlines from `META_APP_SECRET` and signature headers to prevent formatting anomalies from causing intermittent verification failures.

### 2. PII Protection in Structured Cloud Logging

- When signature verification fails, diagnostic logging is strictly environment-scoped.
- **Remote Environments (`DEPLOYMENT_ENV !== 'local'`)**: In staging and production on GCP Cloud Run, `rawBodyPreview` (which contains unredacted customer message text) and expected HMAC digests are omitted from logs. This eliminates PII leakage and protects secret derivation vectors in Google Cloud Logging.
- **Local Development (`DEPLOYMENT_ENV === 'local'`)**: Attaches truncated `rawBodyPreview` and signature digests to assist developers in debugging webhook payloads locally.

---

## 💳 Cashfree Payment Webhooks

The Cashfree webhook listener processes order fulfillment and payment failure events originating from Cashfree Payment Gateway 2.0.

### 1. Ingress Specification

- **Path**: `POST /api/v1/webhooks/payments/cashfree`
- **Security**: Protected by `CashfreeWebhookGuard`.
  - Required Headers:
    - `x-webhook-signature`: Base64-encoded HMAC-SHA256 of `timestamp + rawBody` using `CASHFREE_SECRET_KEY`.
    - `x-webhook-timestamp`: Epoch timestamp (in milliseconds or seconds).
  - **Replay & Format Protection**: Requires strictly numeric `x-webhook-timestamp` (`/^\d+$/`) and verifies server time delta is within 300 seconds (5 minutes).
  - **Raw Body & Non-Empty Secret**: Requires non-empty trimmed `CASHFREE_SECRET_KEY` and exact `request.rawBody` bytes (no `JSON.stringify` fallback), compared via `crypto.timingSafeEqual`.

### 2. Supported Events & Actions

- **`PAYMENT_SUCCESS_WEBHOOK` / `ORDER_PAID`**:
  - Checks financial ledger for existing transaction (`TransactionsService.findByGatewayTransaction`) to avoid re-granting on redeliveries.
  - In an atomic `$transaction`:
    1. Updates `PaymentOrder` status from `PENDING` to `PAID`.
    2. Records the immutable ledger row in `Transaction`.
    3. Allocates credits to the user's `UserCredit` balance.
  - Emits decoupled domain event `PAYMENT_COMPLETED_EVENT`.
- **`PAYMENT_FAILED_WEBHOOK` / `PAYMENT_USER_DROPPED_WEBHOOK`**:
  - Updates `PaymentOrder` to `FAILED` without granting credits.
- **`REFUND_STATUS_WEBHOOK` (`refund_status === 'SUCCESS'`)**:
  - Converts decimal `refund_amount` via `fromGatewayUnitAmount(..., 'decimal')`, captures `refund_type` (`MERCHANT_INITIATED` vs `AUTOMATIC`) and `refund_arn` (`acquirerRef`), validates timestamps safely, and delegates to `PaymentsService.processRefund(...)`.
- **`DISPUTE_CREATED` / `DISPUTE_UPDATED` / `DISPUTE_CLOSED` (and legacy `DISPUTE_STATUS_WEBHOOK`)**:
  - Resolves `cf_payment_id` and `order_id` from `data.order_details` first (falling back to `data.dispute` / `data.order`), captures `payment_group` and `respond_by`, maps official Cashfree statuses via a prototype-safe `Map` (`DISPUTE_CREATED`/`CHARGEBACK_CREATED` -> `OPEN`, `DISPUTE_DOCS_RECEIVED`/`DISPUTE_UNDER_REVIEW`/`PRE_ARBITRATION`/`ARBITRATION` -> `UPDATE`, `DISPUTE_MERCHANT_WON` -> `WON`, `DISPUTE_MERCHANT_LOST`/`DISPUTE_MERCHANT_ACCEPTED` -> `LOST`), and delegates to `PaymentsService.processDispute(...)`.
- **Dashboard Test Pings & Unknown Events**:
  - Acknowledged with `200 OK` (`{ status: "ok" }`) without error, satisfying dashboard reachability tests.

---

## 🧠 Business Logic & Core Concepts

### 1. Composite Handler Pattern (Meta)

After parsing an incoming Meta webhook (e.g., a direct message), the `handleMessageIntent` method loops over an array of injected `WebhookMessageHandler` implementations. It calls `.canHandle(message)` on each and stops at the first one that accepts it. This provides a pluggable architecture for handling different types of DMs (OTPs, support tickets, etc.) without modifying the core service.

### 2. Challenge-Response Handshake & Echo Filtering (Meta)

The `verifyMetaWebhook` method enforces Meta's challenge-response protocol. When subscribing the webhook URL in the Meta Developer Portal, Meta sends a `GET` request with a challenge string. The service verifies the token and returns the _raw string_ challenge (not a JSON object) to complete the handshake. For inbound `POST /api/v1/webhooks/meta` events, `MetaWebhookParser` filters out `is_echo` outbound message echoes (`meta-webhook.parser.ts`) so the backend's own automated DMs never trigger self-verification loops.

---

## 📱 Store Subscription Webhooks (`SubscriptionsWebhookController`)

In addition to `/api/v1/webhooks/*`, store billing webhooks are hosted on `SubscriptionsWebhookController` (`src/modules/subscriptions/subscriptions-webhook.controller.ts`) (`/api/v1/subscriptions/webhooks`, decorated with `@SkipClientIdentity()` and `@SkipAllThrottles()`):

- **`POST /api/v1/subscriptions/webhooks/apple`**: Verifies StoreKit 2 `signedPayload` JWS certificates against Apple Root CA - G3 (`APPLE_ROOT_CA_PEM`), rejects `Sandbox` events in `production`, and maps events into `SubscriptionsService`.
- **`POST /api/v1/subscriptions/webhooks/google`**: Protected by `GcpOidcAuthGuard` (`@ApiBearerAuth('gcp-oidc')`) to prevent spoofed RTDN deliveries and Google Play API quota exhaustion; decodes the Pub/Sub base64 payload, verifies the `purchaseToken` against Google Play Developer API (`encodeURIComponent` on parameters), rejects `testPurchase` events in production, validates authoritative expiry and `lineItems[0].productId`, and relies on `@@unique([storePlatform, storeTransactionId])` / `@@unique([storePlatform, storeEventId])` for idempotency.

---

## 🛠 File & Class Definitions

### Controllers & Guards

- **`WebhooksController` (`src/modules/webhooks/webhooks.controller.ts`)**: Public webhook router (`/api/v1/webhooks`), decorated with `@SkipClientIdentity()`.
- **`MetaWebhookGuard` (`src/modules/webhooks/guards/meta-webhook.guard.ts`)**: Validates `X-Hub-Signature-256` HMAC-SHA256 against `META_APP_SECRET`, with secret trimming and environment-scoped diagnostic logging.
- **`CashfreeWebhookGuard` (`src/modules/webhooks/guards/cashfree-webhook.guard.ts`)**: Validates `x-webhook-signature` against `timestamp + rawBody` (numeric timestamp + non-empty trimmed secret + `rawBody` required).
- **`RazorpayWebhookGuard` (`src/modules/webhooks/guards/razorpay-webhook.guard.ts`)**: Validates `X-Razorpay-Signature` against `rawBody` (non-empty trimmed secret + `rawBody` required).
- **`StripeWebhookGuard` (`src/modules/webhooks/guards/stripe-webhook.guard.ts`)**: Validates `stripe-signature` over `rawBody` via `StripeGateway.constructWebhookEvent` using `STRIPE_WEBHOOK_SECRET` (constant-time comparison + 300-second replay tolerance).
- **`RevenueCatWebhookGuard` (`src/modules/webhooks/guards/revenuecat-webhook.guard.ts`)**: Validates HMAC signature over `timestamp + "." + rawBody` (non-empty trimmed secret + `rawBody` required); `RevenueCatPurchaseHandler` rejects `SANDBOX` events when `isProductionEnvironment()` is true.

### Handlers & DTOs

- **`CashfreePaymentHandler` (`src/modules/webhooks/handlers/cashfree-payment.handler.ts`)**: Atomic fulfillment for Cashfree capture events, `PAYMENT_FAILED` timeline events on failures, plus delegation of `REFUND_STATUS_WEBHOOK` and `DISPUTE_{CREATED,UPDATED,CLOSED}` (reading `data.order_details`) to `PaymentsService.processRefund` / `processDispute`.
- **`RazorpayPaymentHandler` (`src/modules/webhooks/handlers/razorpay-payment.handler.ts`)**: Atomic fulfillment for Razorpay capture events, `PAYMENT_FAILED` timeline events on failures, `Map`-based event routing, plus delegation of `refund.processed` (capturing `acquirer_data.arn`/`utr`) and `payment.dispute.{created,under_review,action_required,won,lost,closed}` (capturing `payment.entity.method`, `respond_by`, `phase`).
- **`StripePaymentHandler` (`src/modules/webhooks/handlers/stripe-payment.handler.ts`)**: Atomic fulfillment for paid Stripe Checkout Sessions (keyed by `payment_intent` `pi_...`), `PAYMENT_FAILED`/`PAYMENT_EXPIRED` timeline events on failed/expired sessions, chronological processing of `charge.refunded` (paginating via `StripeGateway.listSucceededRefundsForCharge` when `has_more: true` or `refunds.data` is empty to avoid `ch_...` key fallback, propagating transient API errors so Stripe retries), zero-/three-decimal normalization via `fromStripeUnitAmount`, inquiry vs formal chargeback routing on `charge.dispute.{created,updated,closed,funds_withdrawn,funds_reinstated}`, and required `StripeGateway` injection for `resolvePaymentIntentFromCharge` (propagating transient lookup errors for retry).
- **`CashfreeWebhookRequestDto` (`src/modules/webhooks/dto/request/cashfree-payment-webhook.request.dto.ts`)**: Resilient DTO decorated with `@AllowNonWhitelisted()`.
- **`StripeWebhookRequestDto` (`src/modules/webhooks/dto/request/stripe-payment-webhook.request.dto.ts`)**: Resilient Stripe `Event` DTO decorated with `@AllowNonWhitelisted()`.
