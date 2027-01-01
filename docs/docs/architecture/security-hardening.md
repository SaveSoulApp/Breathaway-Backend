---
sidebar_position: 12
title: Security Hardening & PII Protection
description: Route-scoped CSP, bounded proxy trust, middleware exclusions, raw-body HMAC verification, recursive PII error scrubbing, non-production gating, and route-scoped response decryption.
---

# 🔐 Security Hardening & PII Protection

This guide documents the cross-cutting application security controls, middleware isolation, PII scrubbing, and environment-gating defenses engineered across the BreathAway NestJS backend.

---

## 🎯 Security Defense Layers

```mermaid
flowchart TD
    REQ[Incoming HTTP Request] --> HELMET["configureSecurity (Helmet)<br/>Route-Scoped CSP + Bounded TRUST_PROXY_HOPS"]
    HELMET -->|"API Routes (/api/v1/*)"| STRICT_CSP["Strict API CSP<br/>default-src 'none', frame-ancestors 'none'"]
    HELMET -->|"Docs Routes (Non-Prod Only: /api/public, /api/admin, /docs)"| DOCS_CSP["Exempted for Swagger / ReDoc / Docusaurus"]

    STRICT_CSP --> RAW["rawBody Buffering<br/>(Cashfree / Razorpay / RevenueCat / Meta HMAC)"]
    RAW --> MW["configureMiddleware()<br/>RequestId & Timezone (excluded on PubSub/Jobs/Webhooks/Health)"]
    MW --> GUARD["Route Guards<br/>ThrottlerGuard -> ClientIdentityGuard -> JwtAuthGuard / OIDC / NonProductionGuard"]
    GUARD --> HANDLER["Controller & Service Logic"]
    HANDLER -->|"Route-Scoped @DecryptResponse(fieldAadMap)"| DECRYPT["DecryptionInterceptor<br/>Explicit Dot-Path + CRYPTO_AAD Allowlist"]
    HANDLER -->|"On Error"| SCRUB["error.utils.ts & PINO_REDACT_PATHS<br/>Strips PII, Secrets, URLs, Streams & Axios Graphs"]
```

---

## 1. Route-Scoped Helmet CSP & Bounded Proxy Trust (`security.config.ts`)

Defined in `src/config/security.config.ts`, `configureSecurity(app, configService)` enforces:

- **Bounded Reverse Proxy Trust**: Sets `app.set('trust proxy', trustProxyHops)` using `TRUST_PROXY_HOPS` (default `1` for Cloud Run GFE; `2` behind External HTTPS ALB), preventing forged `X-Forwarded-For` spoofing.
- **Base Security Headers**: Applies `helmet` globally with `crossOriginResourcePolicy: { policy: 'cross-origin' }`, `nosniff`, and HSTS.
- **Strict API Content Security Policy (`API_CSP_DIRECTIVES`)**: JSON API endpoints enforce `defaultSrc: ["'none'"]`, `frameAncestors: ["'none'"]`, `baseUri: ["'none'"]`, and `formAction: ["'none'"]`, preventing clickjacking and unauthorized script/style execution if an API response is rendered in a browser context.
- **Documentation Path Exemption & Production Disablement**: `setupSwagger()` returns early in production (`isProductionEnvironment(configService)`) and defaults `SWAGGER_ENABLED` to `'false'`. When enabled in non-production environments, `applySwaggerBasicAuth()` protects `/api/public`, `/api/admin`, and `/docs` via `timingSafeEqual` Basic Auth, and `isDocumentationPath()` (`src/config/swagger.constants.ts`) normalizes URLs (percent-decoding, collapsing repeated slashes, stripping trailing slashes, lowercasing) against path-matching bypasses before exempting Swagger UI/ReDoc/Docusaurus assets from the strict API CSP.

---

## 2. Middleware Exclusions & Raw Body Buffering (`middleware.config.ts`)

`configureMiddleware()` (`src/common/middlewares/middleware.config.ts`) registers `RequestIdMiddleware` and `TimezoneMiddleware` globally while explicitly excluding infrastructure and external callback routes that do not transmit mobile tracing headers:

- **Pub/Sub & Internal Jobs**: `pubsub/*`, `internal/jobs/*` (invoked by GCP Pub/Sub & Cloud Scheduler).
- **Webhooks**: `webhooks/*` (invoked by Meta, Cashfree, Razorpay, RevenueCat).
- **Health & Swagger**: `health`, `ready`, `api/public*`, `api/admin*`, and browser icon requests.

Inbound webhook routes rely on Express raw-body buffering (`request.rawBody`) enabled during bootstrap so `MetaWebhookGuard`, `CashfreeWebhookGuard`, `RazorpayWebhookGuard`, and `RevenueCatWebhookGuard` compute HMAC-SHA256 digests over exact wire bytes (without `JSON.stringify` fallbacks) and validate with `crypto.timingSafeEqual`.

---

## 3. Client Identity Production Hardening (`ClientIdentityGuard`)

`ClientIdentityGuard` (`src/common/guards/client-identity.guard.ts`) protects public mobile/web routes:

- **Production Postman Kill-Switch**: When `NODE_ENV === 'production'` or `DEPLOYMENT_ENV === 'production'`, `Platform.POSTMAN` is automatically stripped from `requiredPlatforms` at initialization and rejected at request time, even if `postman` was accidentally left in `REQUIRED_PLATFORMS`.
- **Resilient Config Parsing**: Handles quoted or non-JSON platform lists (e.g., `[ios,android,web]` or comma-separated strings) alongside strict JSON arrays.

---

## 4. Non-Production Endpoint Gating (`NonProductionGuard`)

Internal developer and reset endpoints (`POST /api/v1/admin/dev-login` and `POST /api/v1/admin/database/truncate`) are decorated with `@NonProductionOnly()`, enforced by `NonProductionGuard` (`src/common/guards/non-production.guard.ts`):

- Inspects both `NODE_ENV` and `DEPLOYMENT_ENV`.
- If either equals `'production'`, logs a structured warning (`step: 'non_production_blocked'` with `clientIp` and route) and throws **`404 NotFoundException`** (instead of `403 Forbidden`) to avoid disclosing endpoint existence.
- `POST /api/v1/admin/database/truncate` is additionally hidden via `@ApiExcludeEndpoint()` and stripped from Swagger JSON in `swagger.config.ts`.

---

## 5. Recursive PII Scrubbing, Pino Redaction & Error Serialization

To ensure structured logs (`LoggerService`), `LoggingInterceptor`, `GlobalExceptionFilter`, and `PrismaExceptionFilter` never leak customer PII, credentials, or crash on circular Node.js streams:

- **`scrubPii(text)` & URL Scrubbing**: Redacts email addresses, phone patterns, bearer tokens, and secrets embedded inside arbitrary error messages as well as request URLs (`LoggingInterceptor`, `GlobalExceptionFilter`, and `PrismaExceptionFilter`).
- **`PINO_REDACT_PATHS` (`src/core/logger/logger-redact.constants.ts`)**: Applied in both GCP Cloud Logging and local Pino configurations to redact credentials, tokens, `passphrase`, `encryptedPassphrase`, payment fields, and `otp`/`pin`/`ssn` across top-level and nested log objects.
- **Production 5xx Sanitization**: `GlobalExceptionFilter` checks both `NODE_ENV === 'production'` and `DEPLOYMENT_ENV === 'production'` before masking internal 5xx error details.
- **`sanitizeValue()` & `serializeError()`** (`src/common/utils/error.utils.ts`):
  - Enforces `MAX_SANITIZE_DEPTH` and tracks object graphs via `WeakSet` to eliminate circular-reference stack overflows.
  - Guards against Node.js `Stream` (`[Stream]`), `ServerResponse` (`[ServerResponse]`), functions, symbols, and bigints.
  - Detects Axios and Axios-like errors (`isAxiosLikeError`, `isAxiosResponse`), stripping `config`, `request`, and socket handles so upstream API keys or Authorization headers never enter Cloud Logging. Used across services including `GcpSecretManagerService`.

---

## 6. Route-Scoped Response Decryption (`@DecryptResponse`)

`DecryptionInterceptor` (`src/common/interceptors/decryption.interceptor.ts`) is **never** registered globally. Instead, controllers explicitly opt in via `@DecryptResponse(fieldAadMap)` on `ProfilesController`, `LikesController`, and `MatchesController`:

- **Explicit Allowlist**: Only declared dot-paths (e.g. `firstName`, `lastName`, `otherUser.label`) containing `enc:v1:` envelopes are decrypted, preventing arbitrary response scraping and prototype-pollution path traversal (`__proto__`, `constructor`, `prototype`).
- **Domain AAD Separation (`CRYPTO_AAD`)**: Each path binds decryption to its domain-specific Additional Authenticated Data tag from `src/core/crypto/crypto.constants.ts` (e.g. `UserProfile.firstName`, `Like.label`), preventing cross-column ciphertext substitution (`CWE-345`).

---

## 7. Server-Side Masked Identity Hints (`identity-hint.utils.ts`)

When users opt to send a masked clue with an anonymous like (`POST /api/v1/likes`), `src/common/utils/identity-hint.utils.ts` enforces cryptographic-grade anti-enumeration rules:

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

---

## 8. Tiered Admin Step-Up Authentication (`@RequireAdminTotp`)

While `AdminOidcAuthGuard` validates Google OIDC tokens and GCP IAM project roles, `AdminSecurityModule` (`src/modules/admin/security/`) adds defense-in-depth step-up controls on sensitive administrative surfaces:

- **Envelope-Encrypted TOTP Secrets**: Base32 secrets are encrypted using `IdentityCryptoService.encryptText(..., CRYPTO_AAD.ADMIN_TOTP_SECRET)` (`enc:v1:...` AES-256-GCM + KMS-wrapped data key) and bound to `AdminUser.adminSub` on first sign-in.
- **Atomic Single-Use Replay Guard**: `totpLastUsedTimeStep` (`BigInt`) is updated inside a conditional `updateMany` (`totpLastUsedTimeStep < matchedStep`) so no 6-digit code can be replayed within its 30-second window, even under concurrent requests.
- **Atomic Brute-Force Lockout**: Failed TOTP, replay, and backup-code attempts atomically increment `totpFailedAttempts` (resetting to `1` after an expired `totpLockedUntil` cooldown) and lock verification for 15 minutes after 5 consecutive failures.
- **Fail-Closed Production Step-Up Store**: `AdminStepUpStoreService` persists pending enrollment secrets (10-minute TTL, 5-attempt cap) and 15-minute step-up session tokens (`sha256` hashed keys, invalidated on TOTP reset) in Redis and throws `500` if Redis is unconfigured in production.
- **Hashed Backup Recovery Codes**: 8 single-use `XXXX-XXXX` backup codes are stored exclusively as `IKeyManager.computeHash` (`ByteA`) digests in `AdminTotpBackupCode` and displayed once at enrollment or rotation.
- **Immediate Dashboard Kill-Switch**: `AdminUser.isActive = false` blocks all admin endpoints immediately (including Tier 1 reads) without waiting for the 5-minute GCP IAM Redis cache to expire.
