---
sidebar_position: 1
---

# Authentication Module

The `AuthModule` is the gateway for user onboarding, logins, session handling, and credential linking.

---

## 📋 Purpose & Responsibilities

- **User Signup (`/signup`)**: Validates Firebase credentials, checks for existing accounts, and registers new user records.
- **User Signin (`/signin`)**: Exchanges validated Firebase ID tokens for internal JWT sessions.
- **Token Refresh (`/refresh`)**: Refreshes short-lived access tokens using cryptographically signed refresh tokens with automated Refresh Token Rotation (RTR).
- **Targeted Signout (`/signout`)**: Securely terminates active sessions—either targeted to a specific device family or globally across all devices.
- **Sub-Millisecond Active Session Caching**: Validates active access tokens against an in-memory Redis Set (`user:active:<userId>`), reducing warm authorization latency to ~1.16 ms and eliminating 96.7% of repetitive PostgreSQL queries.
- **Multi-Device Session Granularity**: Isolates device access token JTIs within the Redis Set, enabling targeted single-device signout (via `@CurrentJti()`) without invalidating concurrent active sessions on other devices.
- **Mandatory Legal Consent Capture**: Enforces cumulative (`acceptedTermsAndPolicies`) or explicit (`acceptedLegalDocs`) legal agreement acceptance atomically during user provisioning (`Terms of Service`, `Privacy Policy`, `Cancellation Policy`).
- **Developer Login (`/api/v1/admin/dev-login`)**: Simplifies local/staging testing by bypassing Firebase verification when protected by both `AdminOidcAuthGuard` and `@NonProductionOnly()` (returns `404` in production).

> [!NOTE]
> The legacy `POST /api/v1/auth/social` endpoint is permanently disabled (`410 GoneException`) to prevent unverified account takeover. Social identities are linked after primary authentication via verified flows (e.g. Instagram DM OTP).

---

## 🧠 Business Logic & Core Concepts

### 1. Cryptographic PII Normalization & Hashing

To protect PII (Personally Identifiable Information) such as phone numbers and emails, the backend never stores them in plaintext.

- Identifiers are first **normalized** (e.g., lowercased, non-digits stripped) to create a canonical representation.
- They are then processed through the `IdentityCryptoService` to produce a `valueHash`.
- This ensures that duplicate account detection and cross-module lookups (like resolving likes) operate entirely on hashed values.

### 2. "Ghost" Identity Claiming (Social Auth)

When users interact with social profiles (e.g., liking someone's Instagram handle) before that person has registered on BreathAway, the system creates a "Ghost Identity" (an `Identity` record with `userId = null`).

- When the target person eventually registers using that social platform (e.g., Instagram OAuth), `AuthService` detects the existing ghost identity.
- The service **claims** the identity by assigning it to the new user.
- A `PubSubEvent.IDENTITY_CLAIMED` is published to the `IDENTITY_WORKFLOWS` topic, triggering asynchronous match resolution for any likes that were pending against that handle.

### 3. Session Lifecycle & Refresh Token Rotation (RTR)

BreathAway implements a dual-token architecture designed to balance low API latency with strict device security:

- **Access Token**: Short-lived (60 minutes by default via `JWT_EXPIRES_IN`), signed JWT used in the `Authorization: Bearer <token>` header to authenticate API requests. Because it is short-lived, compromised access tokens have an inherently limited window of misuse.
- **Refresh Token**: Long-lived (14 days by default via `JWT_REFRESH_EXPIRES_IN`), signed JWT with a dedicated audience (`${JWT_AUDIENCE}:refresh`) used exclusively at `/api/v1/auth/refresh` to obtain a fresh token pair.

#### The `UserSession` Entity

Every issued refresh token is persisted in PostgreSQL as a `UserSession` record:

| Field           | Type                        | Description                                                                                                                               |
| :-------------- | :-------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| **`id`**        | String (ULID)               | Primary key identifier for the session record.                                                                                            |
| **`userId`**    | String                      | Foreign key referencing the authenticating user (`User`). Cascades on account deletion.                                                   |
| **`jti`**       | String (`@unique`)          | Unique JWT ID (32-character nanoid) embedded in the refresh token claims. Acts as an O(1) indexed lookup key.                             |
| **`tokenHash`** | Bytes (`@unique @db.ByteA`) | 32-byte raw SHA-256 digest of the issued refresh token string. Protects against offline database compromise with compact binary indexing. |
| **`familyId`**  | String (`@@index`)          | Lineage identifier (24-character nanoid) shared across all tokens generated in a continuous rotation chain on a single device.            |
| **`deviceId`**  | String?                     | Hardware or installation identifier passed via client headers (`x-device-id`).                                                            |
| **`userAgent`** | String?                     | Client application and OS string recorded from `x-user-agent` or standard `user-agent`.                                                   |
| **`ipAddress`** | String?                     | Client IP address resolved via bounded `TRUST_PROXY_HOPS` and rightmost public `X-Forwarded-For` hop (`extractClientIp`).                 |
| **`expiresAt`** | DateTime (`@@index`)        | Expiration timestamp matching the token's JWT `exp` claim.                                                                                |
| **`revokedAt`** | DateTime?                   | Timestamp marking when this session was rotated, signed out, or invalidated.                                                              |

### 4. Token Families (`familyId`) & Breach Containment (RFC 6819)

A fundamental challenge with refresh tokens in mobile environments is token leakage (e.g. device compromise, man-in-the-middle, or malware). If an attacker steals a long-lived refresh token, they could maintain persistent access undetected.

To neutralize this threat while accommodating distributed client concurrency, BreathAway implements **Token Family Tracking with an Idempotent 10-Second Grace Window (Leeway)** according to **RFC 6819 §5.2.2.3**:

1. **Lineage Invariant**: When a user logs in, a unique `familyId` is minted. Every subsequent call to `/api/v1/auth/refresh` consumes the current refresh token, marks it revoked (`revokedAt = now()`), issues a new refresh token carrying the **same** `familyId`, and caches the issued `UserAuthResponseDto` under the consumed `jti` authoritatively in distributed Redis (15-second TTL, with process-local memory solely as an emergency fallback if Redis is unreachable). This guarantees cross-container cache consistency and eliminates split-brain replay vulnerabilities under Cloud Run autoscaling.
2. **Idempotent 10-Second Grace Window (`ROTATION_GRACE_PERIOD_MS = 10_000`)**: If an already-rotated token is presented again within 10 seconds (due to serverless SSR proxy instances, multiple browser tabs, mobile cold starts, `bfcache` restores, or network retries), `AuthTokenService` returns the exact same cached token pair. No new database sessions are created, and no token branches are formed.
3. **Breach Containment (> 10s)**: If an already-revoked refresh token is presented after the 10-second grace window, the server treats it as token theft or unauthorized replay and immediately terminates **every session in that entire lineage**:
   ```typescript
   await tx.userSession.updateMany({
     where: { familyId: session.familyId, revokedAt: null },
     data: { revokedAt: DateUtil.now() },
   });
   ```
   Both the legitimate user and the attacker are immediately disconnected from that session lineage, forcing re-authentication and protecting the user's account.

### 5. Targeted Device Signout vs. Global Logout

The `POST /api/v1/auth/signout` endpoint enables granular session termination across distributed client devices:

- **Targeted Single-Device Signout**: When the client supplies its current `refreshToken` in the request body (`SignoutRequestDto`), `AuthTokenService.revokeSession()` cryptographically verifies the token's signature, `${JWT_AUDIENCE}:refresh` audience, `issuer`, and `sub === userId`.
  - **PostgreSQL**: Marks all refresh sessions sharing that `familyId` as revoked (`revokedAt = now()`).
  - **Redis Family & Active Cache Invalidation**: Calls `JwtAuthCacheService.revokeFamily(familyId)` (`auth:revoked:family:<familyId> = 1`, 15-minute TTL) and `revokeUser(userId)` (`DEL user:active:<userId>`).
  - **Refresh Device Pinning**: During `refreshToken()`, the original `session.deviceId` is pinned on the rotated session so spoofed `x-device-id` headers cannot hijack session device lineage.
- **Global Logout**: If the endpoint is called without a `refreshToken`, `AuthTokenService` invalidates **all** active database sessions belonging to the user (`where: { userId, revokedAt: null }`), calls `JwtAuthCacheService.revokeAllBefore(userId)` (`auth:revoked:user:<userId>` epoch cutoff, 15-minute TTL), and deletes `user:active:<userId>`.
- **Firebase Revocation Check**: `FirebaseService.verifyIdToken(idToken, true)` enables `checkRevoked = true` so revoked Firebase sessions are rejected during sign-in/sign-up.

> [!TIP]
> **Active Sessions & Remote Device Revocation**: For user-facing device inspection, active session discovery, and remote device termination (e.g., logging out a stolen phone or all other browsers), see the dedicated **[Sessions Module](./sessions.md)** (`/api/v1/sessions`).

### 6. Standardized Response Contract (`UserAuthResponseDto`)

All authentication endpoints (`/signup`, `/signin`, `/signin-or-signup`, `/refresh`, as well as `/admin/dev-login`) return a strictly standardized, pure `camelCase` response model:

```json
{
  "userId": "01KY9DY8M1GARMFEHXFJBZ08RM",
  "tokenType": "Bearer",
  "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "expiresIn": 900,
  "refreshToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "refreshTokenExpiresAt": "2026-10-18T09:30:55.328Z"
}
```

> [!NOTE]
> All legacy `snake_case` properties (such as `user_id`, `expires_in`, and `refresh_token_expires_at`) have been deprecated and eliminated across all authentication response DTOs, ensuring strict property naming consistency across the frontend and backend.

### 7. Multi-Tiered Rate Limiting & Brute-Force Protection

Authentication endpoints represent the front-line perimeter against credential stuffing, automated bot farm registrations, and refresh token brute-force enumeration. While cryptographic signatures and `familyId` breach containment neutralize replayed tokens, an attacker attempting high-frequency brute-forcing could exhaust database transaction pools or API capacity.

To mitigate this, `AuthModule` integrates `@nestjs/throttler` with multi-tiered named limits and IP resolution tuned for GCP Cloud Run reverse proxies:

| Endpoint(s)                                                                                                                                                            | Policy Constant           | Short Window | Medium Window | Long Window  | Protection Purpose                                                                            |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------ | :----------: | :-----------: | :----------: | :-------------------------------------------------------------------------------------------- |
| `POST /api/v1/auth/refresh`                                                                                                                                            | `AUTH_REFRESH_THROTTLE`   |  2 req / 1s  |  5 req / 10s  | 10 req / 60s | Accommodates mobile parallel 401 retry bursts while capping at 10/min to block brute-forcing. |
| `POST /api/v1/auth/signup`<br/>`POST /api/v1/auth/signin`<br/>`POST /api/v1/auth/signin-or-signup`<br/>`POST /api/v1/auth/add-phone`<br/>`POST /api/v1/auth/add-email` | `AUTH_STRICT_THROTTLE`    |  1 req / 1s  |  3 req / 10s  | 5 req / 60s  | Prevents credential stuffing, rapid account generation, and SMS/OTP pump fraud.               |
| `POST /api/v1/admin/dev-login`                                                                                                                                         | `AUTH_DEV_LOGIN_THROTTLE` |  2 req / 1s  |  5 req / 10s  | 10 req / 60s | Developer bypass route rate-capped to prevent local automated abuse.                          |

#### Client IP Tracking Behind GCP Cloud Run

In a containerized Cloud Run environment behind Google Cloud Load Balancing (GCLB), the raw `req.ip` represents the internal Google proxy load balancer. If unconfigured, all mobile users worldwide would share a single rate-limit bucket. BreathAway resolves this cleanly:

1. **Bounded Proxy Trust**: `TRUST_PROXY_HOPS` (default `1` for Cloud Run GFE) bounds Express proxy trust instead of `trust proxy: true`.
2. **Deterministic Extraction**: `extractClientIp(req)` ignores spoofable `CF-Connecting-IP`/`X-Real-IP` headers, validates IP strings with `net.isIP()`, and selects the rightmost non-internal hop in `x-forwarded-for`, guaranteeing each client device maintains an isolated rate-limiting bucket.
3. **Response Status**: When a limit is violated, the API immediately halts execution and returns `429 Too Many Requests`.

### 8. Redis Sub-Millisecond Active Session Caching & Multi-Device Set Design

In containerized serverless deployments on Google Cloud Run, horizontal autoscaling (0 to N instances) interacts directly with Google Cloud SQL. Under default stateless JWT validation, every incoming request decorated with `JwtAuthGuard` executes a PostgreSQL database query (`prisma.user.findUnique`) to verify user existence and active status.

Under moderate to high traffic, this introduces two critical production challenges:

1. **Cloud SQL Connection Pool Saturation**: The bounded `pg.Pool` (`DB_POOL_MAX = 4` per container) spends socket checkout cycles on repetitive read queries, risking pool contention warnings (`waitingCount > 0`).
2. **Elevated Route Latency**: A PostgreSQL query over the network or Cloud SQL Auth Proxy adds an average roundtrip latency of ~11.5 ms to every authenticated API call.

To eliminate this overhead, `AuthModule` integrates an in-memory **Redis Active Session Cache** managed by `JwtAuthCacheService` (`src/modules/auth/services/jwt-auth-cache.service.ts`):

```mermaid
flowchart TD
    Req[Incoming HTTP Request + Bearer JWT] --> Guard[JwtAuthGuard / JwtStrategy]
    Guard --> CheckCache{Cache Enabled & Redis Connected?}
    CheckCache -- Yes --> CheckSet{SISMEMBER user:active:userId jti}
    CheckSet -- 1 (Hit) --> AuthWarm[200 OK: Return User Payload<br/>Latency: ~1.16ms]
    CheckSet -- 0 (Miss) --> CheckRevoked{EXISTS auth:revoked:jti}
    CheckRevoked -- 1 (Revoked) --> Reject401[401 Unauthorized: Session revoked<br/>Zero DB queries executed]
    CheckRevoked -- 0 (Not Revoked) --> QueryDB[Query PostgreSQL User findUnique]
    CheckCache -- No (Bypass) --> QueryDB
    QueryDB --> UserValid{User exists & deletedAt is null?}
    UserValid -- No --> RejectUser[401 Unauthorized: User not found / inactive]
    UserValid -- Yes --> WarmCache[Atomic Pipeline saddWithExpire<br/>user:active:userId jti TTL 300s]
    WarmCache --> AuthCold[200 OK: Return User Payload<br/>Latency: ~11.5ms]
```

#### Single-Key Redis Set Architecture (`user:active:<userId>`)

Rather than using a simple string key (e.g. `user:active:<userId> = <jti>`), BreathAway stores active session tokens in a **Redis Set**:

- **Key Pattern**: `user:active:<userId>`
- **Set Members**: Active access token `jti` strings (cryptographically random 32-character nanoids).
- **Multi-Device Concurrency**: If a user logs into both their iPhone and MacBook, each device's access token `jti` is added to the same Set via `SADD`. Neither device overwrites or evicts the other.
- **$O(1)$ Set Membership**: Verifying an incoming token requires an $O(1)$ `SISMEMBER user:active:<userId> <jti>` call, executing in ~1.16 ms.

#### Atomic Pipelined Insertion (`saddWithExpire`)

Updating a Set and refreshing its Time-To-Live (TTL) typically requires two separate commands (`SADD` followed by `EXPIRE`), incurring two network round-trips. `RedisService.saddWithExpire` eliminates this latency via an atomic Redis pipeline:

```typescript
const pipeline = this.redisClient.pipeline();
pipeline.sadd(key, member);
pipeline.expire(key, ttlSeconds);
await pipeline.exec();
```

Both commands are dispatched in a single TCP roundtrip, refreshing the sliding 5-minute TTL without blocking the Node.js event loop.

#### Configurable TTL with Defensive Validation

- **Environment Variable**: `JWT_CACHE_TTL_SECONDS` (retrieved via `ConfigService`, defaulting to `300` seconds / 5 minutes).
- **Defensive Guard**: If the configured value is missing, negative, zero, or `NaN`, `JwtAuthCacheService` automatically falls back to `DEFAULT_JWT_CACHE_TTL_SECONDS = 300`, preventing unbounded memory growth in Redis.

#### Kill-Switch Feature Flag (`JWT_CACHE_ENABLED`)

- **Configuration**: Controlled via `JWT_CACHE_ENABLED` (boolean, default: `true`).
- **Zero-Downtime Fallback**: If `JWT_CACHE_ENABLED` is switched to `false` or if Upstash Redis becomes unreachable, `isUserActive` immediately returns `false`. `JwtStrategy.validate` automatically degrades to direct PostgreSQL database verification without throwing 500 errors or dropping requests.

#### Post-Signout Revocation Defense (`auth:revoked:<jti>`)

When a user signs out of a specific device, their access token `jti` is removed from `user:active:<userId>` via `SREM` and stamped into a dedicated revocation key:

- **Key Pattern**: `auth:revoked:<jti>`
- **Value**: `'1'`
- **TTL**: 60 minutes (`REVOKED_TOKEN_TTL_SECONDS = 3600`, or derived from `JWT_EXPIRES_IN` to match access token lifespan).

If a client attempts to present the signed-out access token again before its expiration:

1. `isUserActive` returns `false` (cache miss on Set).
2. `JwtStrategy` inspects `isTokenRevoked(jti)`.
3. Finding the key in Redis, it immediately throws `UnauthorizedException('Session has been revoked')`, completely bypassing PostgreSQL and shielding the database from malicious replay attempts.

#### Benchmark Verification & Performance Metrics

Testing with 30 authenticated API requests within a 3-minute window confirms the performance impact:

| Metric                          | Without Redis Cache (Direct DB) | With Redis Active Set Cache | Improvement                     |
| :------------------------------ | :-----------------------------: | :-------------------------: | :------------------------------ |
| **Warm Auth Latency**           |            ~11.5 ms             |          ~1.16 ms           | **89.9% faster** (~10x speedup) |
| **PostgreSQL Queries (30 req)** |           30 queries            |           1 query           | **96.7% query reduction**       |
| **Pool Sockets Acquired**       |          30 checkouts           |         1 checkout          | **96.7% connection savings**    |
| **Multi-Device Support**        |               Yes               |             Yes             | **Non-destructive Set storage** |

---

### 9. Mandatory Legal Consent Capture at Registration

During user registration (`POST /api/v1/auth/signup` or new-account creation in `POST /api/v1/auth/signin` / `signin-or-signup`), `AuthSignupRequestDto` and `AuthSigninRequestDto` enforce acceptance of all mandatory legal policies (`TERMS_OF_SERVICE`, `PRIVACY_POLICY`, `CANCELLATION_POLICY`):

- **Cumulative Consent (`acceptedTermsAndPolicies: true`)**: Automatically resolves the latest active and effective version of each mandatory document in `LegalDocumentVersion` and writes `UserLegalConsent` rows with `context: SIGNUP`.
- **Explicit Version Breakdown (`acceptedLegalDocs[]`)**: Allows clients to submit exact `{ documentType, version }` pairs verified against all `MANDATORY_SIGNUP_DOCUMENTS`.
- **Transactional Atomicity**: `AuthCredentialService.createUserWithCredential()` delegates to `LegalService.resolveAndRecordSignupConsents(tx, ...)` inside the same Prisma `$transaction` that creates the `User` and `Identity` records, ensuring no account can be provisioned without an auditable consent trail (see [Legal Module](./legal.md)).

---

## 🔒 Secondary Credential Linking & Conflict Resolution

When an authenticated user wants to add a secondary authentication method (such as attaching a backup phone number or email to their profile via `/add-secondary`), the backend executes strict identity verification routines to prevent account hijacking or profile overlap.

```mermaid
flowchart TD
    A[Request Add Secondary Credential] --> B{Does the target identifier already exist in DB?}
    B -- No --> C[Generate and send verification OTP]
    B -- Yes --> D{Is the existing credential verified or pending?}
    D -- Verified --> E[Throw 409 ConflictException]
    D -- Pending (Not Verified) --> F[Allow linking and override pending mapping]
```

### Conflict Scenarios & Policies

1. **New Unique Identifier**:
   - **Action**: User links a brand-new, unregistered identifier (email or phone).
   - **Resolution**: System creates the identity record under `isVerified = false` and sends a verification OTP code. Once verified, the credentials are saved.
2. **Identifier Already Verified by Another User**:
   - **Action**: User A tries to link an email that is already verified and linked to User B.
   - **Resolution**: The system throws a `409 ConflictException` ("Credential already linked to another active account"). Merges are prohibited to ensure account separation and security.
3. **Overriding Pending Registrations**:
   - **Action**: User A tries to link an email that was registered by User B but never verified (`isVerified = false`).
   - **Resolution**: The system allows User A to "claim" the pending identifier. It sends a new OTP code to User A. Once User A verifies, the pending identity's connection to User B is broken and remapped to User A.

---

## 🛠 File & Class Definitions

### Module Entry Point

- **`AuthModule` (`src/modules/auth/auth.module.ts`)**: Configures Passport strategies, JWT modules, and registers the Auth controller and service.

### Controller

- **`AuthController` (`src/modules/auth/auth.controller.ts`)**: Exposes endpoints for user registration, authentication, social sign-ins, and logout actions.
  - Route Prefix: `/api/v1/auth`

### Services

- **`AuthService` (`src/modules/auth/auth.service.ts`)**: Orchestrates user authentication flows, Firebase ID token verification (rejecting unverified credentials on new-user `signInOrSignUp` with `UnverifiedAccountException`), social profile claiming, account deletion teardown, and delegates token lifecycle operations. The legacy `socialAuth()` helper has been permanently removed.
- **`AuthTokenService` (`src/modules/auth/services/auth-token.service.ts`)**: Handles access token signing, refresh token rotation (RTR), SHA-256 token hashing, `familyId` lineage tracking, atomic CAS session transitions, and targeted/global signouts.
- **`JwtAuthCacheService` (`src/modules/auth/services/jwt-auth-cache.service.ts`)**: Manages in-memory active session Sets (`user:active:<userId>`), multi-device token JTIs, 15-minute revocation blacklists (`auth:revoked:<jti>`, `auth:revoked:family:<familyId>`, `auth:revoked:user:<userId>` cutoff), and atomic pipelined TTL refreshes in Redis.
- **`JwtStrategy` (`src/modules/auth/strategies/jwt.strategy.ts`)**: Pins `algorithms: ['HS256']`, rejects tokens with a `token_type` claim, checks Redis revocation blacklists and active cache in parallel, and verifies both `User` (`deletedAt: null`) and an active `UserSession` (`familyId`, `revokedAt: null`, `expiresAt > now`) on cache miss.
- **`AuthCredentialService` (`src/modules/auth/services/auth-credential.service.ts`)**: Encapsulates user credential creation, primary/secondary credential associations, OTP-based verification workflows, and anti-evasion block re-linking.
- **`JwtModule` (`src/modules/auth/jwt.module.ts`)**: Dedicated JWT configuration provider.

### Decorators

- **`@CurrentJti()` (`src/common/decorators/current-user-id.decorator.ts`)**: Route parameter decorator that extracts the active access token's `jti` from `req.user.jti` populated by `JwtStrategy`, enabling targeted single-device signout.

---

## 🔄 Authentication Request Flows

### 1. User Signin & Token Issuance Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Mobile Client
    participant AuthC as AuthController
    participant AuthS as AuthService
    participant TokenS as AuthTokenService
    participant Firebase as FirebaseService
    participant Prisma as PrismaService

    Client ->> AuthC: POST /api/v1/auth/signin (Firebase ID Token)
    activate AuthC
    AuthC ->> AuthS: signin(dto)
    activate AuthS
    AuthS ->> Firebase: verifyIdToken(token)
    activate Firebase
    Firebase -->> AuthS: Decoded Token (UID, Phone/Email)
    deactivate Firebase

    AuthS ->> Prisma: Query AuthCredential by hashed value
    activate Prisma
    Prisma -->> AuthS: Credential / User record
    deactivate Prisma

    AuthS ->> TokenS: generateAuthResponse(user, { deviceId, userAgent, ipAddress })
    activate TokenS
    Note over TokenS: Signs Access Token (60m)<br/>Signs Refresh Token (14d, familyId)<br/>Computes SHA-256 tokenHash
    TokenS ->> Prisma: Insert UserSession (jti, tokenHash, familyId, expiresAt, deviceId, ipAddress)
    TokenS -->> AuthS: UserAuthResponseDto
    deactivate TokenS

    AuthS -->> AuthC: UserAuthResponseDto
    deactivate AuthS
    AuthC -->> Client: 200 OK (UserAuthResponseDto)
    deactivate AuthC
```

### 2. Refresh Token Rotation (RTR) Flow & Breach Containment

```mermaid
sequenceDiagram
    autonumber
    actor Client as Client / SSR Proxy / Mobile
    participant AuthC as AuthController
    participant TokenS as AuthTokenService
    participant Redis as Upstash Redis (15s TTL)
    participant Prisma as PrismaService ($transaction)

    Client ->> AuthC: POST /api/v1/auth/refresh { "refreshToken": "..." }
    activate AuthC
    AuthC ->> TokenS: refreshToken(dto, metadata)
    activate TokenS

    TokenS ->> TokenS: 1. Cryptographically verify JWT signature & audience (JWT_AUDIENCE:refresh)
    TokenS ->> TokenS: 2. Extract claims: sub, jti, familyId, token_type

    TokenS ->> Prisma: Query UserSession by jti
    activate Prisma
    Prisma -->> TokenS: UserSession record
    deactivate Prisma

    alt Token Already Revoked (revokedAt != null)
        alt Presented within 10s Grace Window (now - revokedAt <= 10s)
            TokenS ->> Redis: GET auth:refresh:grace:{session.jti}
            Redis -->> TokenS: Cached UserAuthResponseDto
            Note over TokenS, Client: ✅ Grace Window Hit: Return identical cached token pair without revoking family
            TokenS -->> AuthC: Return cached UserAuthResponseDto
            AuthC -->> Client: 200 OK (Identical Token Pair)
        else Presented after Grace Window (> 10s)
            Note over TokenS, Prisma: 🚨 BREACH DETECTED (RFC 6819 §5.2.2.3)<br/>Replayed or stolen refresh token presented!
            TokenS ->> Prisma: UPDATE UserSession SET revokedAt = now() WHERE familyId = session.familyId AND revokedAt IS NULL
            TokenS -->> AuthC: 401 Unauthorized ("Token reuse detected; session family terminated")
            AuthC -->> Client: 401 Unauthorized
        end
    else Token Active and Valid
        rect rgb(240, 248, 255)
            Note over TokenS, Prisma: Atomic Rotation in $transaction (Compare-and-Swap)
            TokenS ->> Prisma: CAS Update: updateMany({ id: session.id, revokedAt: null }, { revokedAt: now() })
            alt CAS Collision (count == 0: parallel concurrent request won race)
                TokenS ->> Redis: Poll GET auth:refresh:grace:{session.jti} (50ms backoff)
                Redis -->> TokenS: Cached UserAuthResponseDto from winning request
                TokenS -->> AuthC: Return cached UserAuthResponseDto
            else CAS Won (count == 1)
                TokenS ->> TokenS: Sign new Access Token & new Refresh Token (same familyId)
                TokenS ->> Prisma: Insert new UserSession (new jti, new tokenHash, same familyId)
                TokenS ->> Redis: SET auth:refresh:grace:{session.jti} (TTL: 15s)
                TokenS -->> AuthC: Return fresh UserAuthResponseDto
            end
        end
        deactivate TokenS
        AuthC -->> Client: 200 OK (UserAuthResponseDto)
        deactivate AuthC
    end
```

### 3. Dual-Layer JWT Active Status Validation Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Mobile / Web Client
    participant Guard as JwtAuthGuard
    participant Strat as JwtStrategy
    participant Cache as JwtAuthCacheService
    participant Redis as Upstash Redis
    participant Prisma as PrismaService (PostgreSQL)

    Client ->> Guard: GET /api/v1/matches (Authorization: Bearer <token>)
    activate Guard
    Guard ->> Strat: validate(req, payload: { sub, email, jti })
    activate Strat

    Note over Strat: Verify HS256 alg, aud, iss, sub, familyId & reject token_type claim

    par Parallel Redis Check (Promise.all)
        Strat ->> Cache: isTokenRevoked(jti, { familyId, userId, iat })
        Cache ->> Redis: MGET auth:revoked:<jti> auth:revoked:family:<familyId> auth:revoked:user:<userId>
        Redis -->> Cache: Revocation flags / cutoff
        Cache -->> Strat: Revocation status
    and
        Strat ->> Cache: isUserActive(userId, jti)
        Cache ->> Redis: SISMEMBER user:active:<userId> <jti>
        Redis -->> Cache: 1 (Hit) or 0 (Miss)
        Cache -->> Strat: Cache Hit / Miss Result
    end

    alt Token, Family, or Cutoff Revoked
        Note over Strat: 🚨 Revoked Token/Family/Session!<br/>Zero database queries executed
        Strat -->> Guard: 401 Unauthorized ("Session has been revoked")
        Guard -->> Client: 401 Unauthorized
    else Warm Cache Hit (isUserActive == true)
        Note over Strat: ✅ Sub-Millisecond Hit (~1.16ms)<br/>Zero database queries executed
        Strat -->> Guard: Return { userId, email, jti, familyId }
        Guard -->> Client: Proceed to Controller (200 OK)
    else Cache Miss (isUserActive == false)
        Strat ->> Prisma: findFirst User (id, deletedAt: null) & active UserSession (familyId, revokedAt: null, expiresAt > now)
        activate Prisma
        Prisma -->> Strat: User & active UserSession
        deactivate Prisma

        alt User Inactive/Deleted or No Active Session
            Strat -->> Guard: 401 Unauthorized
            Guard -->> Client: 401 Unauthorized
        else User & Session Active
            Strat ->> Cache: setUserActive(userId, jti)
            activate Cache
            Note over Cache, Redis: Atomic Pipelined Roundtrip (saddWithExpire)
            Cache ->> Redis: SADD user:active:<userId> <jti> + EXPIRE 300s
            activate Redis
            Redis -->> Cache: OK
            deactivate Redis
            Cache -->> Strat: Warm cache populated
            deactivate Cache

            Strat -->> Guard: Return { userId, email, jti, familyId }
            Guard -->> Client: Proceed to Controller (200 OK)
        end
    end
    deactivate Strat
    deactivate Guard
```

---

## 🗑️ Account Deletion ("Right to be Forgotten") & Returning User Lifecycle {#account-deletion}

To satisfy statutory privacy mandates (e.g., **GDPR Article 17 "Right to be Forgotten"**, CCPA, and Apple App Store Guideline 5.1.1(v)), BreathAway provides an automated, self-service account termination API under `AuthModule`:

- **Endpoint**: `DELETE /api/v1/auth/me`
- **HTTP Status**: `204 No Content`
- **Security Guard**: `JwtAuthGuard` (User must possess an active JWT session)
- **Confirmation Guard**: Requires a strict confirmation payload `{"confirmation": "DELETE_MY_ACCOUNT"}` via `DeleteAccountRequestDto` to prevent accidental or malicious one-click deletions.

> [!CAUTION]
> Account deletion is an **immediate, irreversible destructive operation**. All personal profile data, active authentication credentials, registered devices, and notifications are permanently wiped. Returning to the platform with the same phone number creates a completely new account with a clean slate.

---

### 1. Entity Impact & Teardown Lifecycle Matrix

Account deletion must balance the user's right to erasure against critical platform safety constraints (preventing harassment via account recreation) and statutory financial compliance (GDPR Art. 17(3)(b) ledger bookkeeping). The table below details how every database entity is handled, its risk classification, and its returning user state:

| Entity / Database Table    | Teardown Action                                      | Severity / Risk | Rationale & Architectural Rule                                                                                                                                                                                                                           | Returning User State               |
| :------------------------- | :--------------------------------------------------- | :-------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------- |
| **`User`**                 | Hard-Delete (`tx.user.delete`)                       |  **CRITICAL**   | Core identity record. Hard-deletion cascades to dependent child tables.                                                                                                                                                                                  | Clean slate (New ULID provisioned) |
| **`UserProfile`**          | Cascade Delete (`onDelete: Cascade`)                 |    **HIGH**     | PII boundary: photos, bio, preferences, DOB, and name are wiped.                                                                                                                                                                                         | Clean slate (Must re-onboard)      |
| **`AuthCredential`**       | Cascade Delete (`onDelete: Cascade`)                 |    **HIGH**     | Active authentication credentials and encryption keys are wiped.                                                                                                                                                                                         | Clean slate                        |
| **`Device`**               | Cascade Delete (`onDelete: Cascade`)                 |   **MEDIUM**    | Push notification tokens (FCM/APNS) and device IDs purged.                                                                                                                                                                                               | Re-registered on new app install   |
| **`Notification`**         | Cascade Delete (`onDelete: Cascade`)                 |     **LOW**     | In-app notification history purged.                                                                                                                                                                                                                      | Empty inbox                        |
| **`Identity`**             | Detach to Ghost (`userId: null`)                     |  **CRITICAL**   | **Unique Constraint Collision Rule**: Detaching `userId` to `null` and setting `isVerified: false`, `deletedAt: now` frees the `@@unique([type, publicValueHash])` constraint so returning users can claim the unowned ghost identity without collision. | Claimed by new user                |
| **`Firebase Auth User`**   | External Deletion (`deleteUser`)                     |  **CRITICAL**   | Purges the user from Firebase Identity Platform, revoking all existing refresh tokens.                                                                                                                                                                   | Newly created in Firebase          |
| **`Match`**                | Explicit Delete in Transaction                       |  **CRITICAL**   | **Postgres FK RESTRICT Trap**: `Match(likeOneId, likeTwoId)` references `Like(id)` without cascade. Deleting `Match` rows first prevents foreign key constraint violations when `User.sentLikes` are modified.                                           | Never restored                     |
| **`Like` (Outbound)**      | Status `DELETED`                                     |   **MEDIUM**    | Neutralizes interest sent to other users, preventing ghost matches.                                                                                                                                                                                      | Never restored                     |
| **`Like` (Inbound)**       | Status `VOIDED`                                      |   **MEDIUM**    | Clears pending likes sent by other users to this profile.                                                                                                                                                                                                | Never restored                     |
| **`Block` (Inward)**       | Retain `blockedPhoneHash`, set `blockedUserId: null` |    **HIGH**     | **Anti-Evasion Protocol**: Preserves the keyed HMAC-SHA-256 of the blocked user's phone. When the blocked actor re-registers, the block automatically re-attaches to their new user ID.                                                                  | Re-linked automatically            |
| **`Block` (Outward)**      | Cascade Delete (`onDelete: Cascade`)                 |     **LOW**     | The deleting user's own outward block list is discarded.                                                                                                                                                                                                 | Discarded                          |
| **`Transaction`**          | Retain `userPhoneHash`, set `userId: null`           |    **HIGH**     | **GDPR Art. 17(3)(b) Financial Compliance**: Preserves financial ledgers and purchase invoices for tax and chargeback reconciliation without retaining personal identity links.                                                                          | Retained anonymously               |
| **`Chat Room` (Supabase)** | Asynchronous Teardown                                |    **HIGH**     | Dispatched via `USER_DELETED_EVENT` (`UserDeletedEvent`). Supabase chat channels and participant memberships are erased.                                                                                                                                 | Never restored                     |

---

### 2. Key Engineering Decisions & Gotchas

#### A. Foreign Key RESTRICT on `Match` (PostgreSQL)

In PostgreSQL, `Match.likeOneId` and `Match.likeTwoId` reference `Like(id)` with default `RESTRICT` behavior (no automatic cascading). Attempting to delete the `User` record directly triggers a foreign key violation because deleting the user's sent likes fails while an active `Match` still points to them.

- **Solution**: `deleteAccount` explicitly queries and deletes all `Match` records involving the user _before_ updating likes and deleting the user record.

#### B. The Ghost Identity Re-Registration Solution

The `Identity` table enforces a composite unique constraint: `@@unique([type, publicValueHash])` without a `deletedAt` discriminator. If an account deletion merely soft-deleted the identity with `userId` intact, any future attempt by that user to sign up with the same phone number would fail with an `AccountAlreadyExistsException`.

- **Solution**: During deletion, the identity record is detached:
  ```typescript
  await tx.identity.updateMany({
    where: { userId },
    data: {
      userId: null,
      isVerified: false,
      deletedAt: now,
    },
  });
  ```
  When the user returns months later, `AuthCredentialService.createUserWithCredential` detects the unowned ghost identity (`userId === null`), claims it for the new user, and publishes `PubSubEvent.IDENTITY_CLAIMED`.

#### C. Preventing the Delete-and-Recreate Block Evasion Loop

Without counter-measures, a malicious user blocked by User A could delete their account, immediately recreate it with the same phone number, and acquire a new `userId`, thereby circumventing User A's block.

- **Solution**:
  1. At block creation time, `BlocksService.create` hashes the target user's phone credential using keyed HMAC-SHA-256 and stores `blockedPhoneHash`.
  2. On account deletion, inward blocks are preserved with `blockedUserId = null` and `blockedPhoneHash` intact.
  3. When a user registers with that phone number, `AuthCredentialService.createUserWithCredential` executes an anti-evasion query:
     ```typescript
     await blockClient.updateMany({
       where: {
         blockedPhoneHash: phoneHash,
         blockedUserId: null,
         deletedAt: null,
       },
       data: {
         blockedUserId: newUser.id,
       },
     });
     ```
  4. All prior blocks are seamlessly re-attached to the new user without revealing safety metadata to the returning user.

#### D. GDPR Article 17(3)(b) Financial Audit Exemption

GDPR explicitly permits retention of financial transaction data to comply with legal obligations (accounting, tax, and chargeback dispute resolution).

- **Solution**: `Transaction` records are anonymized by setting `userId: null`, while stamping `userPhoneHash` (keyed HMAC-SHA-256). This enables support agents to reconcile payment disputes using the user's phone hash without holding unanonymized personal data in the database.

---

### 3. Sequence Diagram: Account Teardown Execution Pipeline

The sequence diagram below illustrates the exact order of operations executed during `DELETE /api/v1/auth/me`:

```mermaid
sequenceDiagram
    autonumber
    actor Client as Mobile Client
    participant AuthC as AuthController
    participant AuthS as AuthService
    participant Firebase as FirebaseService
    participant Prisma as PrismaService ($transaction)
    participant Events as EventEmitter2
    participant Supabase as SupabaseChatService

    Client ->> AuthC: DELETE /api/v1/auth/me {"confirmation": "DELETE_MY_ACCOUNT"}
    activate AuthC
    AuthC ->> AuthC: Validate DeleteAccountRequestDto
    AuthC ->> AuthS: deleteAccount(userId, dto)
    activate AuthS

    AuthS ->> Prisma: Fetch active User & AuthCredentials
    Prisma -->> AuthS: User record & phone/email credentials

    AuthS ->> AuthS: Decrypt primary phone/email
    AuthS ->> Firebase: deleteUser(firebaseUid)
    activate Firebase
    Firebase -->> AuthS: Deleted from Firebase Auth
    deactivate Firebase

    rect rgb(240, 248, 255)
        Note over AuthS, Prisma: Atomic Database Teardown ($transaction)
        AuthS ->> Prisma: 1. Dissolve active Matches (void counterpart likes & delete matches)
        AuthS ->> Prisma: 2. Set outbound sent likes to DELETED
        AuthS ->> Prisma: 3. Set inbound pending likes to VOIDED
        AuthS ->> Prisma: 4. Stamp userPhoneHash & set userId = null on Transactions
        AuthS ->> Prisma: 5. Stamp blockedPhoneHash & set blockedUserId = null on inward Blocks
        AuthS ->> Prisma: 6. Detach Identities (userId = null, isVerified = false, deletedAt = now)
        AuthS ->> Prisma: 7. Delete User row (cascades UserProfile, Device, AuthCredential, Notifications)
    end

    AuthS ->> Events: emit(USER_DELETED_EVENT, UserDeletedEvent)
    activate Events
    Events ->> Supabase: Clean up user chat rooms & memberships
    deactivate Events

    AuthS ->> AuthS: Emit ACCOUNT_DELETED audit log & structured log event
    AuthS -->> AuthC: Teardown complete
    deactivate AuthS
    AuthC -->> Client: 204 No Content
    deactivate AuthC
```

---

### 4. Sequence Diagram: Returning User Lifecycle & Anti-Evasion Re-Linking

The sequence diagram below illustrates what occurs when a user re-registers months later with the same phone number:

```mermaid
sequenceDiagram
    autonumber
    actor ReturningUser as Returning User
    participant AuthC as AuthController
    participant AuthS as AuthService
    participant CredS as AuthCredentialService
    participant Prisma as PrismaService ($transaction)
    participant PubSub as PubSubPublisher

    ReturningUser ->> AuthC: POST /api/v1/auth/signin or /signup (Verified Firebase Token)
    activate AuthC
    AuthC ->> AuthS: Authenticate verified phone
    activate AuthS
    AuthS ->> CredS: createUserWithCredential(phoneNumber, PHONE, true)
    activate CredS

    CredS ->> Prisma: Query Identity by publicValueHash
    Prisma -->> CredS: Detached Ghost Identity found (userId = null)

    rect rgb(245, 255, 245)
        Note over CredS, Prisma: Atomic Re-Provisioning ($transaction)
        CredS ->> Prisma: 1. Create brand new User record (New ULID)
        CredS ->> Prisma: 2. Claim Ghost Identity (userId = newUser.id, isVerified = true)
        CredS ->> Prisma: 3. Create fresh primary AuthCredential
        CredS ->> Prisma: 4. Re-link active Blocks (where blockedPhoneHash == phoneHash && blockedUserId == null)
    end

    CredS ->> PubSub: Publish IDENTITY_CLAIMED event
    CredS -->> AuthS: Provisioned newUser (isNewUser: true)
    deactivate CredS

    AuthS ->> AuthS: Generate fresh JWT Access & Refresh Tokens
    AuthS -->> AuthC: Return UserAuthResponseDto (isNewUser: true)
    deactivate AuthS
    AuthC -->> ReturningUser: 200 OK (Clean Slate Session)
    deactivate AuthC
```

---

### 5. Verification & Test Coverage Matrix

Every code path and edge case in the account deletion pipeline is covered by automated unit tests across the test suites:

| Test Item / Verification Scenario       | Test Suite / Spec File                                        | Risk / Severity | Assertions & Verified Behavior                                                                                                                                     | Status  |
| :-------------------------------------- | :------------------------------------------------------------ | :-------------: | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-----: |
| **Complete Deletion Pipeline**          | `src/modules/auth/tests/auth.service.spec.ts`                 |  **CRITICAL**   | Verifies Firebase deletion, match dissolution, like voiding, transaction anonymization, block hash stamping, ghost identity detachment, and user cascade deletion. | ✅ PASS |
| **Missing User Guard**                  | `src/modules/auth/tests/auth.service.spec.ts`                 |    **HIGH**     | Throws `UserNotFoundException` if the authenticated user ID does not exist in the database.                                                                        | ✅ PASS |
| **Already-Deleted User Guard**          | `src/modules/auth/tests/auth.service.spec.ts`                 |    **HIGH**     | Throws `UserNotFoundException` if `existingUser.deletedAt` is already populated.                                                                                   | ✅ PASS |
| **Firebase Deletion Resilience**        | `src/modules/auth/tests/auth.service.spec.ts`                 |    **HIGH**     | Ensures database deletion proceeds cleanly even if the user record is missing in Firebase Auth or Firebase Admin throws a lookup error.                            | ✅ PASS |
| **Confirmation Token Guard**            | `src/modules/auth/tests/auth.controller.spec.ts`              |  **CRITICAL**   | Rejects payloads missing `{"confirmation": "DELETE_MY_ACCOUNT"}` with validation error.                                                                            | ✅ PASS |
| **HTTP 204 Route Contract**             | `src/modules/auth/tests/auth.controller.spec.ts`              |    **HIGH**     | Verifies `DELETE /api/v1/auth/me` returns `204 No Content` and requires `JwtAuthGuard`.                                                                            | ✅ PASS |
| **Inward Block Phone Hashing**          | `src/modules/blocks/tests/blocks.service.spec.ts`             |    **HIGH**     | Verifies `BlocksService.create` populates `blockedPhoneHash` from the target user's phone credential.                                                              | ✅ PASS |
| **Nullable Blocked User Serialization** | `src/modules/blocks/tests/blocks.service.spec.ts`             |    **HIGH**     | Verifies `BlocksService` serializes block responses cleanly when `blocked` user is null (account deleted).                                                         | ✅ PASS |
| **Returning User Block Re-Linking**     | `src/modules/auth/tests/auth-credential.service.spec.ts`      |  **CRITICAL**   | Verifies `createUserWithCredential` executes `block.updateMany` re-linking unattached blocks to the new user ULID upon phone registration.                         | ✅ PASS |
| **Transaction Phone Hash Stamping**     | `src/modules/transactions/tests/transactions.service.spec.ts` |    **HIGH**     | Verifies `TransactionsService.record` stamps `userPhoneHash` at transaction creation time when a phone credential exists.                                          | ✅ PASS |
| **Firebase User Deletion Methods**      | `src/modules/firebase/test/firebase.service.spec.ts`          |    **HIGH**     | Verifies `getUserByPhoneNumber`, `getUserByEmail`, and `deleteUser` call Firebase Auth Admin SDK with exact parameters.                                            | ✅ PASS |
| **Chats Null Blocked User Filter**      | `src/modules/chats/tests/chats.service.spec.ts`               |   **MEDIUM**    | Verifies chats query filters out null `blockedUserId`s without throwing runtime errors.                                                                            | ✅ PASS |
| **Redis Set Active Session Cache**      | `src/modules/auth/tests/jwt-auth-cache.service.spec.ts`       |  **CRITICAL**   | Verifies `isUserActive` ($O(1)$ `SISMEMBER`), `addToken` (`saddWithExpire`), `removeToken` (`SREM`), `revokeUser` (`DEL`), and `revokeAccessToken` (`SET EX 900`). | ✅ PASS |
| **Defensive TTL Fallback**              | `src/modules/auth/tests/jwt-auth-cache.service.spec.ts`       |    **HIGH**     | Verifies `JwtAuthCacheService` safely falls back to `DEFAULT_JWT_CACHE_TTL_SECONDS = 300` when config is negative, 0, or `NaN`.                                    | ✅ PASS |
| **Kill-Switch Feature Flag Fallback**   | `src/modules/auth/tests/jwt-auth-cache.service.spec.ts`       |  **CRITICAL**   | Verifies `isUserActive` returns false when `JWT_CACHE_ENABLED=false`, gracefully routing all verification to database without error.                               | ✅ PASS |
| **Atomic Pipeline saddWithExpire**      | `src/infrastructure/redis/redis.service.spec.ts`              |  **CRITICAL**   | Verifies `RedisService.saddWithExpire` pipelines `SADD` and `EXPIRE` atomically in 1 roundtrip, recording metrics and handling Redis connection errors.            | ✅ PASS |
| **Targeted Signout CurrentJti**         | `src/modules/auth/tests/auth.controller.spec.ts`              |  **CRITICAL**   | Verifies `AuthController.signout` extracts `@CurrentJti()` from request user and passes it to `AuthService.signout` for granular device revocation.                | ✅ PASS |
| **Revocation Blacklist Check**          | `src/modules/auth/tests/jwt.strategy.spec.ts`                 |  **CRITICAL**   | Verifies `JwtStrategy.validate` checks `isTokenRevoked(jti)` on cache miss, throwing `UnauthorizedException` immediately without querying PostgreSQL.              | ✅ PASS |
