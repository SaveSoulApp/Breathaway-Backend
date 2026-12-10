---
sidebar_position: 12
title: Security Hardening & PII Protection
description: Route-scoped CSP, middleware exclusions, raw-body HMAC verification, recursive PII error scrubbing, non-production gating, and server-side hint masking.
---

# 🔐 Security Hardening & PII Protection

This guide documents the cross-cutting application security controls, middleware isolation, PII scrubbing, and environment-gating defenses engineered across the BreathAway NestJS backend.

---

## 🎯 Security Defense Layers

```mermaid
flowchart TD
    REQ[Incoming HTTP Request] --> HELMET["configureSecurity (Helmet)<br/>Route-Scoped CSP + Trust Proxy"]
    HELMET -->|"API Routes (/api/v1/*)"| STRICT_CSP["Strict API CSP<br/>default-src 'none', frame-ancestors 'none'"]
    HELMET -->|"Docs Routes (/api/public, /api/admin)"| DOCS_CSP["Exempted for Swagger / ReDoc UI Assets"]

    STRICT_CSP --> RAW["rawBody Buffering<br/>(Cashfree / Razorpay / Meta HMAC)"]
    RAW --> MW["configureMiddleware()<br/>RequestId & Timezone (excluded on PubSub/Jobs/Webhooks/Health)"]
    MW --> GUARD["Route Guards<br/>ThrottlerGuard -> ClientIdentityGuard -> JwtAuthGuard / OIDC / NonProductionGuard"]
    GUARD --> HANDLER["Controller & Service Logic"]
    HANDLER -->|"On Error"| SCRUB["error.utils.ts (serializeError & scrubPii)<br/>Strips PII, Secrets, Streams & Axios Graphs"]
```

---

## 1. Route-Scoped Helmet CSP (`security.config.ts`)

Defined in [`src/config/security.config.ts`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/config/security.config.ts), `configureSecurity(app)` enforces:

- **Base Security Headers**: Applies `helmet` globally with `crossOriginResourcePolicy: { policy: 'cross-origin' }`, `nosniff`, and HSTS.
- **Strict API Content Security Policy (`API_CSP_DIRECTIVES`)**: JSON API endpoints enforce `defaultSrc: ["'none'"]`, `frameAncestors: ["'none'"]`, `baseUri: ["'none'"]`, and `formAction: ["'none'"]`, preventing clickjacking and unauthorized script/style execution if an API response is rendered in a browser context.
- **Documentation Path Exemption**: `isDocumentationPath()` exempts `/api/public`, `/api/admin`, and `/redoc` paths from the strict CSP so Swagger UI and ReDoc bundles, fonts, and inline scripts load cleanly.

---

## 2. Middleware Exclusions & Raw Body Buffering (`middleware.config.ts`)

[`configureMiddleware()`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/common/middlewares/middleware.config.ts) registers `RequestIdMiddleware` and `TimezoneMiddleware` globally while explicitly excluding infrastructure and external callback routes that do not transmit mobile tracing headers:

- **Pub/Sub & Internal Jobs**: `pubsub/*`, `internal/jobs/*` (invoked by GCP Pub/Sub & Cloud Scheduler).
- **Webhooks**: `webhooks/*` (invoked by Meta, Cashfree, Razorpay, RevenueCat).
- **Health & Swagger**: `health`, `ready`, `api/public*`, `api/admin*`, and browser icon requests.

Inbound webhook routes rely on Express raw-body buffering (`request.rawBody`) enabled during bootstrap so `MetaWebhookGuard`, `CashfreeWebhookGuard`, and `RazorpayWebhookGuard` compute HMAC-SHA256 digests over exact wire bytes and validate with `crypto.timingSafeEqual`.

---

## 3. Client Identity Production Hardening (`ClientIdentityGuard`)

[`ClientIdentityGuard`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/common/guards/client-identity.guard.ts) protects public mobile/web routes:

- **Production Postman Kill-Switch**: When `NODE_ENV === 'production'` or `DEPLOYMENT_ENV === 'production'`, `Platform.POSTMAN` is automatically stripped from `requiredPlatforms` at initialization and rejected at request time, even if `postman` was accidentally left in `REQUIRED_PLATFORMS`.
- **Resilient Config Parsing**: Handles quoted or non-JSON platform lists (e.g., `[ios,android,web]` or comma-separated strings) alongside strict JSON arrays.

---

## 4. Non-Production Endpoint Gating (`NonProductionGuard`)

Internal developer and reset endpoints (`POST /api/v1/admin/dev-login` and `POST /api/v1/admin/database/truncate`) are decorated with `@NonProductionOnly()`, enforced by [`NonProductionGuard`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/common/guards/non-production.guard.ts):

- Inspects both `NODE_ENV` and `DEPLOYMENT_ENV`.
- If either equals `'production'`, logs a structured warning (`step: 'non_production_blocked'` with `clientIp` and route) and throws **`404 NotFoundException`** (instead of `403 Forbidden`) to avoid disclosing endpoint existence.
- `POST /api/v1/admin/database/truncate` is additionally hidden via `@ApiExcludeEndpoint()` and stripped from Swagger JSON in `swagger.config.ts`.

---

## 5. Recursive PII Scrubbing & Error Serialization (`error.utils.ts`)

To ensure structured logs (`LoggerService`) and `GlobalExceptionFilter` never leak customer PII, credentials, or crash on circular Node.js streams:

- **`scrubPii(text)`**: Redacts email addresses, phone patterns, bearer tokens, and secrets embedded inside arbitrary error messages.
- **`sanitizeValue()` & `serializeError()`** ([`error.utils.ts`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/common/utils/error.utils.ts)):
  - Enforces `MAX_SANITIZE_DEPTH` and tracks object graphs via `WeakSet` to eliminate circular-reference stack overflows.
  - Guards against Node.js `Stream` (`[Stream]`), `ServerResponse` (`[ServerResponse]`), functions, symbols, and bigints.
  - Detects Axios and Axios-like errors (`isAxiosLikeError`, `isAxiosResponse`), stripping `config`, `request`, and socket handles so upstream API keys or Authorization headers never enter Cloud Logging.

---

## 6. Server-Side Masked Identity Hints (`identity-hint.utils.ts`)

When users opt to send a masked clue with an anonymous like (`POST /api/v1/likes`), [`identity-hint.utils.ts`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/common/utils/identity-hint.utils.ts) enforces cryptographic-grade anti-enumeration rules:

```mermaid
flowchart LR
    IN["Input: identityId + revealedIndices[]"] --> OWN["Verify sender owns verified PHONE or INSTAGRAM identity"]
    OWN --> CANON["Extract canonical value:<br/>PHONE = national digits (no +countryCode)<br/>INSTAGRAM = lowercase without @"]
    CANON --> BOUNDS{"length >= 5 and<br/>1 <= count <= min(3, floor(length * 0.4))?"}
    BOUNDS -- No --> ERR["400 InvalidMaskedHintException"]
    BOUNDS -- Yes --> MASK["Build string with '•' masking<br/>(avoids WhatsApp '*' bold collision)"]
```

- **Prefix Protection**: Phone hints extract national subscriber digits (`parsed.nationalNumber`) so users do not waste reveal slots on country codes, then prepend `+<countryCallingCode> ` for display.
- **Anti-Overexposure Cap**: Enforces `MIN_MASKED_HINT_LENGTH = 5`, `MAX_MASKED_HINT_REVEALED_CHARS = 3`, and `MAX_MASKED_HINT_EXPOSURE_RATIO = 0.4`.
- **Markdown-Safe Masking**: Uses `•` (`MASKED_HINT_CHAR`) instead of `*` so WhatsApp templates do not misinterpret adjacent asterisks as bold formatting.
