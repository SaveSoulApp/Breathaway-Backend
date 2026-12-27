---
sidebar_position: 3
---

# Architecture Guide

This guide provides a comprehensive overview of the **BreathAway** backend system architecture, design patterns, and engineering standards.

---

## 🏗 High-Level Architecture

The BreathAway backend is built as a modular monolith using the NestJS framework. It is designed to run in stateless, containerized environments (such as Google Cloud Run) and offloads persistent states to managed services (PostgreSQL via Cloud SQL, Redis via Cloud Memorystore).

```mermaid
graph TD
    Client[Client Applications / Mobile App] -->|HTTPS Requests| LB[Load Balancer]
    LB -->|Stateless Routes| CloudRun[GCP Cloud Run - NestJS App]

    subgraph Core Services
        CloudRun -->|Write/Read| DB[(PostgreSQL Cloud SQL)]
        CloudRun -->|Cache / Throttle| Cache[(Redis Cache)]
        CloudRun -->|Decrypt / Encrypt| KMS[GCP Key Management Service]
        CloudRun -->|Read Secrets| SecretManager[GCP Secret Manager]
        CloudRun -->|Push notifications| FCM[Firebase Cloud Messaging]
        CloudRun -->|Async Events| PubSub[GCP Pub/Sub]
    end

    subgraph App Architecture
        AppModule[AppModule]
        AppModule --> CoreModules[Core Modules: Logger, Prisma, Secrets]
        AppModule --> BusinessModules[Business Modules: Auth, Likes, Matches, Credits]
    end
```

---

## 📦 Core Architecture Patterns

We enforce strict SOLID principles and NestJS architectural paradigms:

### 1. Modularity & Separation of Concerns

Each feature is encapsulated in its own NestJS module folder under `src/modules/`. Communication between modules is handled via explicit dependency injection (DI) or NestJS's `EventEmitter` for asynchronous decoupling.

- **Controllers**: Responsible _only_ for handling incoming HTTP requests, routing, status codes, and returning response payloads.
- **Services**: Contain the core domain business logic. They do not interact with raw request objects.
- **Repositories**: Database queries are encapsulated within dedicated modules or services (e.g., `PrismaService`), ensuring that controllers never execute Prisma commands directly.

### 2. Strict DTO Architecture

Every endpoint must have validation schema classes using `class-validator` and `class-transformer`.

- **Request DTOs**: Named `[action]-[entity].request.dto.ts`. Used to filter, sanitize, and validate incoming query parameters or request bodies.
- **Response DTOs**: Named `[entity].response.dto.ts`. Used with interceptors to ensure no internal schema columns or fields leak to the client.

### 3. Hashed & Encrypted PII (Zero-Plaintext Privacy)

To comply with global privacy standards (GDPR Articles 5, 25, 32, 34), personal identifiable information (PII) is encrypted at rest using application-layer envelope encryption backed by Google Cloud KMS:

- **Hashed Identifiers**: Lookup identifiers like email addresses and phone numbers are hashed using keyed HMAC-SHA-256 into 32-byte raw binary columns (`publicValueHash Bytes @db.ByteA`) for compact B-Tree indexability.
- **Dedicated Binary Envelope Columns**: Raw contact handles in `Identity` (`publicValueCiphertext`, `publicValueWrappedKey`, `publicValueIv`, `publicValueTag`) are persisted as raw `Bytes @db.ByteA` binary columns via `CryptoUtils` (`src/core/crypto/crypto.utils.ts`) rather than hex/Base64 strings.
- **Compact Envelope Columns**: Direct customer names (`UserProfile.firstName`, `UserProfile.lastName`) and romantic annotations (`Like.label`) are serialized as self-describing compact envelopes (`enc:v1:...`) in PostgreSQL `TEXT` columns.
- **Zero-Plaintext Invariant**: Plaintext is never persisted in Supabase/PostgreSQL, protecting database dumps, replicas, and logs from PII exposure.
- **Deep Dive**: See the dedicated [Database & Prisma ORM Architecture](./architecture/database.md#-field-level-envelope-encryption-fle-for-pii) and [Security Hardening & PII Protection](./architecture/security-hardening.md) guides.

### 4. Decoupled Domain Events

To prevent cross-cutting leakage and tight coupling, domain feature services **never** call notification delivery mechanics directly.

- **Domain Events**: Domain services (`Auth`, `Likes`, `MatchResolver`, `Credits`, etc.) emit strongly typed domain events via NestJS `EventEmitter2` (e.g. `LIKE_SENT_EVENT`, `MATCH_CREATED_EVENT`).
- **Centralized Listener**: The `NotificationEventsListener` in `NotificationsModule` subscribes to domain events via `@OnEvent(EVENT, { async: true })`, resolves recipient profile data, and orchestrates channel dispatch (`PUSH`, `EMAIL`, `WHATSAPP`).
- **Zero Coupling**: Feature modules never import `NotificationsModule` or inject `NotificationsService`.
- **Deep Dive**: See the dedicated [Decoupled Domain Events Architecture](./architecture/domain-events.md) guide.

### 5. Web Payments & Gateway Orchestration

The platform provides a provider-agnostic, secure payment orchestration engine for web clients:

- **Dumb Frontend Model**: The client app never calculates prices or selects payment gateways. It provides purchase intent (`planId`), and the backend dynamically routes to the appropriate gateway (e.g. Razorpay) based on regional database routing rules (`PaymentGatewayRoute`).
- **Cryptographic Security**: Client callbacks and webhooks require HMAC-SHA256 signature verification compared using `crypto.timingSafeEqual`.
- **Atomic Double-Grant Prevention**: Credit fulfillment and ledger insertion execute inside a single atomic Prisma transaction with conditional updates and unique constraint guards (`P2002`/`P2025`).
- **Autonomous Reconciliation**: An autonomous background sweeper (`PaymentsReconciliationService`) polls stale `PENDING` orders every 2 minutes to settle dropped webhooks and terminate expired checkouts.
- **Deep Dive**: See the dedicated [Web Payments Architecture & Gateway Orchestration](./architecture/payments.md) guide.

### 6. Resilient External HTTP Clients

To protect the application from hung socket leaks, distribute tracing context across third-party boundaries, and avoid brittle unit test monkey-patching, all external HTTP requests are routed through a centralized service:

- **Centralized Wrapper**: Third-party APIs (Instagram, Google Play, Resend, Brevo, Mailgun, LiteApp, IPinfo) are consumed exclusively via `HttpClientService` (`@infrastructure/http`), wrapping an underlying Axios client. Transactional emails utilize an autonomous cascading failover chain (`FailoverEmailAdapter`) across Resend, Brevo, and Mailgun.
- **Distributed Tracing Propagation**: Outgoing request interceptors automatically extract `requestId` and `traceContext` from CLS (`nestjs-cls`) and inject `x-request-id` and `x-cloud-trace-context` HTTP headers.
- **Bounded Timeouts**: All outbound calls enforce bounded default execution timeouts (`HTTP_CLIENT_TIMEOUT_MS`, default 10,000ms), safeguarding Cloud Run container sockets.
- **Deep Dive**: See the dedicated [Resilient External HTTP Clients](./architecture/http-client.md) guide.

### 7. Redis-Backed Sub-Millisecond Active Session Caching

To prevent Cloud SQL connection pool depletion and minimize warm route latency under Cloud Run autoscaling, user authentication uses a dual-layer strategy:

- **Redis Set Active Store**: Active access token `jti` strings are held in an in-memory Redis Set (`user:active:<userId>`). Checking active status is an $O(1)$ set membership verification (`SISMEMBER`), completing in ~1.16 ms (**89.9% faster** than direct database queries).
- **Cloud SQL Pool Protection**: Eliminates 96.7% of repetitive `User` read queries across authenticated routes, preserving the bounded connection pool (`DB_POOL_MAX = 8` in deploy scripts, `4` schema default) for transactional writes.
- **Multi-Device Concurrency**: Using a Redis Set allows multiple concurrent sessions (e.g. mobile app and desktop browser) without key collisions or accidental overwrites.
- **Atomic Pipelining**: Cache population and sliding TTL refresh execute in a single round-trip via `saddWithExpire`.
- **Targeted & Family Signout Blacklisting**: Checks `auth:revoked:<jti>`, `auth:revoked:family:<familyId>`, and `auth:revoked:user:<userId>` (user-wide revocation cutoff) in parallel with active-set membership, and pins `HS256` while rejecting `token_type` claims on access routes.
- **Deep Dive**: See the dedicated [Redis JWT Active Session Caching](./architecture/jwt-cache.md) guide.

### 8. Distributed Redis Rate Limiting & Security Hardening

- **Multi-Instance Throttling**: `ThrottlerStorageRedisService` synchronizes `@nestjs/throttler` hit counters and blockouts across autoscaled Cloud Run containers using atomic Lua scripting (`IS_THROTTLING_ENABLED_VIA_REDIS=true`), with rightmost public IP tracking (`TRUST_PROXY_HOPS` + `net.isIP()`).
- **Route-Scoped CSP, Decryption & PII Scrubbing**: `configureSecurity()` locks down API JSON responses with strict Helmet CSP (`default-src 'none'`, `frame-ancestors 'none'`) and bounded `TRUST_PROXY_HOPS`; `@DecryptResponse(fieldAadMap)` restricts `DecryptionInterceptor` to declared dot-paths with `CRYPTO_AAD` domain separation; and `PINO_REDACT_PATHS` + `error.utils.ts` scrub PII, URLs, and circular streams from logs.
- **Deep Dive**: See [Distributed Redis Rate Limiting & Lua Scripting](./architecture/redis-rate-limiting.md) and [Security Hardening & PII Protection](./architecture/security-hardening.md).

---

## 🔄 Request Lifecycle & Global Enhancers

NestJS executes multiple layers of interceptors, guards, and filters on every incoming request.

```mermaid
sequenceDiagram
    autonumber
    Client ->> ThrottlerGuard: HTTP Request
    activate ThrottlerGuard
    ThrottlerGuard -->> Client: 429 Too Many Requests (if rate-limited)
    ThrottlerGuard ->> ClientIdentityGuard: Approved
    deactivate ThrottlerGuard

    activate ClientIdentityGuard
    ClientIdentityGuard -->> Client: 401 Unauthorized (if invalid app headers)
    ClientIdentityGuard ->> JwtAuthGuard: Approved
    deactivate ClientIdentityGuard

    activate JwtAuthGuard
    opt Protected Route (JwtAuthGuard)
        JwtAuthGuard ->> Redis: SISMEMBER user:active:userId jti
        alt Cache Miss / Not Revoked
            JwtAuthGuard ->> DB: Query User findUnique & populate Redis
        end
        JwtAuthGuard -->> Client: 401 Unauthorized (if invalid or revoked)
    end
    JwtAuthGuard ->> LoggingInterceptor: Approved
    deactivate JwtAuthGuard

    activate LoggingInterceptor
    LoggingInterceptor ->> ValidationPipe: Request logged
    deactivate LoggingInterceptor

    activate ValidationPipe
    ValidationPipe -->> Client: 400 Bad Request (if body is invalid)
    ValidationPipe ->> Controller: Request validated & typed
    deactivate ValidationPipe

    activate Controller
    Controller ->> Service: Invoke domain logic
    activate Service
    Service -->> Controller: Domain Model
    deactivate Service
    Controller -->> LoggingInterceptor: Controller Response
    deactivate Controller

    activate LoggingInterceptor
    LoggingInterceptor -->> Client: JSON Response + Request duration logged
    deactivate LoggingInterceptor

    Note over Client, Service: If any exception is thrown, it is intercepted by PrismaExceptionFilter or GlobalExceptionFilter.
```

---

## Coding Standards and Guidelines

When developing in the BreathAway backend, you must strictly follow these engineering conventions:

### Import Management

To keep import statements clean and readable:

- Use **absolute path aliases** (e.g. `@modules/auth/...`, `@common/guards/...`) for any imports traversing more than two directory levels up (i.e. avoiding `../../../`).
- Keep imports ordered:
  1. Built-in Node.js modules (e.g. `crypto`, `fs`).
  2. External packages (e.g. `@nestjs/common`, `rxjs`).
  3. Absolute path internal modules (e.g. `@core/...`, `@infrastructure/...`).
  4. Local relative path files.

### Naming Conventions

- **Files**: Use `kebab-case` and appropriate type suffixes (e.g. `create-user.request.dto.ts`, `profiles.controller.ts`).
- **Classes**: Use `PascalCase` (e.g. `ProfilesController`, `CreditsService`).
- **Methods & Variables**: Use `camelCase` (e.g. `findUserById`, `activeSubscription`).
- **Constants**: Use `UPPER_SNAKE_CASE` (e.g. `MAX_RETRY_COUNT`).
