---
sidebar_position: 19
---

# Subscriptions Module

The `SubscriptionsModule` manages plan configurations, user subscriptions, and billing transactions, enforcing idempotency checks on external store events.

---

## 📋 Purpose & Responsibilities

- **Plan Configuration**: Serves plan definitions (validity, pricing, trial periods, and granted credits).
- **Billing State Tracking**: Stores user subscriptions and parses updates from store platforms.
- **Auto-Renewal Execution**: Grants credit balances to users automatically upon subscription renewal logs.
- **Administrative Pricing & Governance**: Managed via the dedicated [Subscription Plans & Pricing Admin Guide](./subscription-plans-admin.md).

---

## ⚙️ Managed Enums

The subscription system uses the following enums to represent billing and transaction states:

### 1. SubscriptionPlanStatus

Defines the availability of a subscription plan:

- **`ACTIVE`**: Plan is active and can be purchased by users.
- **`INACTIVE`**: Plan is archived or deprecated; no new signups allowed.

### 2. SubscriptionStatus

Tracks the lifecycle state of a user's subscription:

- **`ACTIVE`**: Subscription is currently paid and active.
- **`EXPIRED`**: Period ended and was not renewed.
- **`CANCELLED`**: Auto-renew disabled, active until the current period ends.
- **`GRACE_PERIOD`**: Billing failure occurred; attempting recovery with temporary access.
- **`PAUSED`**: The user paused the subscription (Google Play).
- **`REVOKED`**: Terminated by store support (e.g. following a chargeback or refund).

### 3. StorePlatform & CurrencyCode

- **`StorePlatform`**: Billing engine (`APPLE`, `GOOGLE`).
- **`CurrencyCode`**: Mapped currencies (`INR`, `USD`, `SGD`, `AED`, `GBP`, `EUR`, `AUD`).

### 4. SubscriptionEventType

Defines the categories of log events captured in `SubscriptionEvent`:

- **`INITIAL_PURCHASE`**, `RENEWAL`, `CANCELLATION`, `GRACE_PERIOD_ENTERED`, `BILLING_RECOVERY`, `REFUND`, `EXPIRY`, `REVOCATION`.

### 5. SubscriptionPriceChangeType

Classifies price audit events in `SubscriptionPlanPriceHistory`:

- **`INITIAL_PRICE`**: Created upon initial regional pricing configuration.
- **`BASE_PRICE_INCREASE`**: Permanent base anchor price hike.
- **`BASE_PRICE_DECREASE`**: Permanent base anchor price reduction.
- **`PROMO_SCHEDULED`**: Promotional discount window scheduled (`discountedPrice`, `discountStartsAt`, `discountEndsAt`).
- **`PROMO_ENDED`**: Promotion cleared or expired.
- **`PROMO_UPDATED`**: Active promotion discount or date window revised.
- **`PRICE_UPDATED`**: Generic price metadata modification.
- **`PRICE_DELETED`**: Regional pricing row decommissioned (closed in history).

---

## 🗄️ Core Database Models

- **`SubscriptionPlan`**: Represents product tiers (`name`, `creditsGranted`, `validityDays`, `appleProductId`, `googleProductId`, `sortOrder`, `isActive`).
- **`SubscriptionPlanPrice`**: Multi-currency geo-pricing rows per country/currency (`originalPrice`, `discountedPrice`, `discountStartsAt`, `discountEndsAt`). Unique by `[planId, countryCode, currencyCode]`.
- **`SubscriptionPlanPriceHistory`**: Immutable bi-temporal audit snapshots (`effectiveFrom`, `effectiveTo`, `changeType`, `changedByUserId`, `changeReason`). Foreign key `priceId` is nullable with `ON DELETE SET NULL` to preserve historical integrity.
- **`UserSubscription`**: User entitlement tracking (`status`, `expiresAt`, `currentPeriodEnd`, `autoRenew`, composite unique `@@unique([storePlatform, storeTransactionId])`).
- **`SubscriptionEvent`**: Idempotent audit logs of store billing events (composite unique `@@unique([storePlatform, storeEventId])`).

---

## 🧠 Business Logic & Core Concepts

### 1. Client-Initiated Verification & Store Receipt Security

Apple and Google send server-to-server webhooks for purchases, but these can be delayed. `POST /api/v1/subscriptions/verify-purchase` (`SubscriptionsService.verifyAndCreateSubscription`) provisions subscriptions immediately while enforcing strict cryptographic and store API verification:

- **Apple StoreKit 2 JWS Verification (`AppleSubscriptionService`)**:
  - Validates `signedTransactionInfo` JWS chains (`alg: ES256`, `x5c` certificate chain anchored to `APPLE_ROOT_CA_G3_PEM` / `APPLE_ROOT_CA_PEM`, and `bundleId` matching `APPLE_BUNDLE_ID`).
  - Rejects `Sandbox` transactions when `NODE_ENV === 'production'`, throwing `InvalidAppleJwsException` (`400`) on tampered, expired, or mismatched payloads.
- **Google Play Developer API Verification (`GoogleSubscriptionService`)**:
  - Verifies `purchaseToken` and `productId` directly against the Google Play Developer API (`subscriptionsv2`) using URL-encoded `packageName` (`GOOGLE_PACKAGE_NAME`) and `purchaseToken`.
  - **Deprecated `packageName` Field**: `VerifyPurchaseRequestDto.packageName` is marked `deprecated: true` and ignored server-side to prevent client package spoofing.
  - **Production Test-Purchase, State & Product Binding**: Rejects `testPurchase` entries in production (`isProductionEnvironment`), requires `subscriptionState` to be `SUBSCRIPTION_STATE_ACTIVE` or `SUBSCRIPTION_STATE_IN_GRACE_PERIOD`, asserts `lineItems[0].productId === dto.productId` when present, and derives authoritative expiry from `lineItems[0].expiryTime ?? expiryTime`.
  - Throws `InvalidGooglePurchaseException` or `InvalidSubscriptionDatesException` if verification fails or returned timestamps are invalid/unparseable.
- **Anti-Theft Cross-Account Protection & Atomic Idempotency (`P2002`)**:
  - Lookup by `(storePlatform, storeTransactionId)` checks ownership and DB uniqueness (`@@unique([storePlatform, storeTransactionId])` on `UserSubscription`, `@@unique([storePlatform, storeEventId])` on `SubscriptionEvent`) with Prisma `P2002` idempotent handling: re-verifying by the same user is idempotent (returning the existing subscription without double-granting credits), while claiming another user's receipt throws `409 ConflictException`.

### 2. Maintenance Sweep (Orphaned Expirations)

Sometimes a renewal or cancellation webhook is dropped or delayed permanently. The `expireSubscriptions()` method runs as a background cron to sweep the database for any active subscriptions whose `expiresAt` is in the past, transitioning them safely to `EXPIRED` and generating the necessary event logs.

### 3. Dynamic Regional Pricing & Geolocation

When clients query active plans (`GET /api/v1/subscriptions/plans`), prices are dynamically resolved and localized to the user's geographic region. The backend serves as the authoritative pricing authority, determining country from authenticated profile data or public client IP via IPinfo Lite, preventing frontend price manipulation.

---

## 🔒 Billing Idempotency & Duplicate Prevention

Apple App Store and Google Play Store webhooks (often routed via aggregators like RevenueCat) operate on an **at-least-once delivery guarantee**. This means the payment platform may send the same transaction webhook multiple times if network delays occur during acknowledgment.

If processed repeatedly without safety checks, the server would grant duplicate credit balances to the user, creating a severe business risk.

To enforce idempotency, the system handles event ingestion as follows:

```mermaid
flowchart TD
    A[Incoming Billing Webhook] --> B{Does storeEventId exist in SubscriptionEvent table?}
    B -- Yes --> C[Ignore payload as duplicate event]
    B -- No --> D[Open Prisma Transaction]
    D --> E[Insert event logs in SubscriptionEvent]
    D --> F[Update UserSubscription status]
    D --> G[Invoke CreditsService to grant plan credits]
    D --> H[Commit Transaction & return 200 OK]
```

1. **Unique Event Key**: Every transaction webhook contains a unique event identifier from the store (`storeEventId`).
2. **Pre-Flight Lookup**: Before initiating database write operations or calling the ledger services, the system queries the `SubscriptionEvent` table for the matching `storeEventId`.
3. **Early Exit**: If a match is found, the backend logs a duplicate warning and immediately responds with a `200 OK` (acknowledging receipt without executing changes), skipping credit grants.
4. **Atomic Updates**: If the event is unique, updates are executed inside a Prisma transaction, ensuring the subscription state and credit ledger logs commit together.

---

## 🔄 Subscription Log Event Pipeline

```mermaid
sequenceDiagram
    autonumber
    actor Store as Apple App Store / Google Play
    participant Webhook as SubscriptionsWebhookController
    participant Service as SubscriptionsService
    participant Credits as CreditsService

    Store ->> Webhook: Post Webhook Event (Type: RENEWAL)
    activate Webhook
    Webhook ->> Service: processWebhookEvent(payload)
    activate Service

    Service ->> Service: Check storeEventId uniqueness
    alt Duplicate Event
        Service -->> Webhook: Exits early (No credits granted)
        Webhook -->> Store: 200 OK
    else Unique Event
        Service ->> Service: Write SubscriptionEvent record
        Service ->> Service: Update UserSubscription (status: ACTIVE)

        Service ->> Credits: grantCredits(userId, plan.creditsGranted, source: SUBSCRIPTION)
        activate Credits
        Note over Credits: Writes CREDIT ledger entry
        Credits -->> Service: Ledger Entry
        deactivate Credits

        Service -->> Webhook: Process Complete
        deactivate Service
        Webhook -->> Store: 200 OK
        deactivate Webhook
    end
```

---

## 🌍 Regional Pricing & IP Geolocation (IPinfo Lite)

To show appropriate regional pricing and currency without relying on client-side location reports, the backend acts as the authoritative source of truth for the caller's country when fetching active subscription plans.

### Country Resolution Hierarchy

The country code is resolved using a strict four-tier hierarchy:

```mermaid
flowchart TD
    Start["GET /api/v1/subscriptions/plans"] --> CheckAuth{"Is user authenticated via Bearer token?"}
    CheckAuth -- Yes --> CheckProfile{"Does User.countryCode exist in DB?"}
    CheckProfile -- Yes --> UseProfile["1. Use User.countryCode (First Source of Truth)"]
    CheckProfile -- No --> CheckQuery
    CheckAuth -- No --> CheckQuery{"Is countryCode passed in query param?"}

    CheckQuery -- Yes --> UseQuery["2. Use explicit query parameter"]
    CheckQuery -- No --> CheckIP{"Is public client IP available?"}

    CheckIP -- Yes --> CallIPinfo["Query IPinfo Lite API (api.ipinfo.io/lite/{ip}) + Redis Cache"]
    CallIPinfo --> IsSuccess{"Lookup successful & valid 2-letter country?"}
    IsSuccess -- Yes --> UseIP["3. Use IP-detected countryCode"]
    IsSuccess -- No --> UseDefault
    CheckIP -- No --> UseDefault["4. Fallback to DEFAULT_COUNTRY_CODE ('US')"]

    UseProfile --> CheckRoute{"Enabled PaymentGatewayRoute\nexists for country?"}
    UseQuery --> CheckRoute
    UseIP --> CheckRoute
    CheckRoute -- Yes --> FilterPlans["Query SubscriptionPlan & Prices [country, US]"]
    CheckRoute -- No --> UseUS["Fallback to DEFAULT_COUNTRY_CODE ('US')"]
    UseDefault --> FilterPlans
    UseUS --> FilterPlans
```

1. **User Profile (`User.countryCode`)**: If the request contains an authenticated JWT Bearer token and the user's account has a `countryCode` in the database, it is taken as the **first source of truth**, bypassing external lookups.
2. **Explicit Query Parameter (`countryCode`)**: If the user has no set profile country or is unauthenticated, an explicit query parameter `?countryCode=XX` is respected (useful for currency switchers or testing).
3. **Public Client IP (`@ClientIp()` via IPinfo Lite)**: For unauthenticated or profile-empty users, the public client IP is extracted from reverse proxy headers and resolved via `IpGeolocationService` (with Redis caching).
4. **Server Default Fallback**: If the IP lookup fails, times out, or the IP is private/loopback, it gracefully falls back to `DEFAULT_COUNTRY_CODE` (configured in env, defaulting to `'US'`).

### Route-Gated Regional Pricing & Graceful Fallback

Local pricing for a non-default country is only surfaced when that country is actively enabled for checkout:

- **Enabled Gateway Route Check**: For any non-default resolved country (e.g., `IN`, `SG`), `SubscriptionPlansService.listActivePlans()` checks whether at least one enabled `PaymentGatewayRoute` (`enabled: true`) exists for that country. If no enabled route exists, the effective country immediately falls back to `DEFAULT_COUNTRY_CODE` (`'US'`).
- **Per-Plan Price Fallback**: The database queries prices for `[effectiveCountryCode, defaultCountryCode]`. If a plan has prices for `effectiveCountryCode`, those prices are returned; if a plan lacks a regional price row, it falls back to the `'US'` (`USD`) price row.
- **Explicit Currency Metadata**: The returned response always includes `countryCode` and `currencyCode` in `prices[]` so client applications know the exact currency being presented.

### Component Architecture

- **`@ClientIp()` Parameter Decorator** (`src/common/decorators/client-ip.decorator.ts`):
  Extracts the public client IP from the `X-Forwarded-For` header set by Google Front End (GFE) / Cloud Load Balancer in GCP Cloud Run, with fallbacks to `req.ip` and `req.socket.remoteAddress`.
- **`IpGeolocationService`** (`src/infrastructure/ip-geolocation/ip-geolocation.service.ts`):
  Lightweight service calling `https://api.ipinfo.io/lite/{ip}` (`getCountryCodeByIp`) with `IPINFO_TOKEN` passed via `Authorization: Bearer` header. Caches resolved country codes in Redis (`ip:geo:country:{ip}`) for **30 days** (with a **5-minute** negative cache sentinel `__neg__` on failure/empty responses) to avoid external rate limits and latency spikes. Validates IPs via `net.isIP()` and filters private, CGNAT (`100.64.0.0/10`), link-local, and loopback IP ranges without hitting the external API.
- **`SubscriptionPlansService.listActivePlans()`** (`src/modules/subscriptions/services/subscription-plans.service.ts`):
  Coordinates the 4-tier resolution hierarchy, enabled-route gating, and localized price filtering with `'US'` (`USD`) fallback.

### Environment Configuration

| Variable               | Type             | Default     | Description                                                                               |
| :--------------------- | :--------------- | :---------- | :---------------------------------------------------------------------------------------- |
| `IPINFO_TOKEN`         | string           | `undefined` | IPinfo Lite API token. If omitted, lookups log a warning and fallback to default country. |
| `IPINFO_TIMEOUT_MS`    | number           | `1500`      | Abort timeout in milliseconds for IPinfo HTTP calls.                                      |
| `DEFAULT_COUNTRY_CODE` | string (2 chars) | `'US'`      | System-wide fallback country code (`US` / `USD`) when geolocation or routing is absent.   |

### Local Testing & Mocking with Postman

You can test regional pricing locally by mocking the client IP address using the `X-Forwarded-For` header:

1. **Endpoint**: `GET http://localhost:3000/api/v1/subscriptions/plans`
2. **Add Header**: `X-Forwarded-For: <target_ip>`
3. **Testing Tips**:
   - **Do not send `Authorization: Bearer <token>`** when testing raw IP geolocation, because `User.countryCode` is priority #1.
   - Use public ISP IP addresses for accurate regional testing:
     - India (`IN`): `122.160.0.1` (Airtel) or `49.40.8.179` (Jio)
     - United States (`US`): `8.8.8.8` (Google DNS)
     - United Kingdom (`GB`): `81.2.69.142`
   - _Note on Anycast IPs_: Global CDN addresses like Cloudflare (`103.21.244.2`) or Twitter (`104.244.42.1`) are geolocated to `US` in IPinfo because their organization headquarters are in the United States.
