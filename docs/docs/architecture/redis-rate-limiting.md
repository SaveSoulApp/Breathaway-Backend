---
sidebar_position: 13
title: Distributed Redis Rate Limiting & Lua Scripting
description: Cloud Run distributed throttling via ThrottlerStorageRedisService, atomic Redis Lua scripts, and modular per-domain rate limit policies.
---

# ⚡ Distributed Redis Rate Limiting & Lua Scripting

Because BreathAway runs horizontally across stateless **Google Cloud Run** container instances (0 to N scaling), in-memory rate-limit counters allow an attacker's requests to be spread across multiple containers, multiplying effective throughput. To enforce consistent global limits and eliminate race conditions, BreathAway coordinates throttling and multi-key quota enforcement in **Redis** using **atomic Lua scripts**.

---

## 🏗 Global Distributed Throttler (`ThrottlerStorageRedisService`)

`ThrottlerStorageRedisService` (`src/infrastructure/redis/throttler-storage-redis.service.ts`) implements NestJS `@nestjs/throttler`'s `ThrottlerStorage` interface and is wired globally via `ThrottlerModule.forRootAsync()` in `AppModule`.

```mermaid
flowchart TD
    REQ[Incoming HTTP Request] --> SKIP{"@SkipAllThrottles()?"}
    SKIP -- Yes --> ALLOW[Bypass ThrottlerGuard<br/>Only /health, PubSub, Internal Jobs, Signature-Guarded Webhooks]
    SKIP -- No --> GUARD["ThrottlerGuard<br/>(Rightmost Public IP via @ClientIp() / User key)"]
    GUARD --> FLAG{"IS_THROTTLING_ENABLED_VIA_REDIS<br/>& REDIS_CLIENT active?"}
    FLAG -- "No / Redis Error" --> MEM["In-Memory Fallback<br/>(ThrottlerStorageService)"]
    FLAG -- Yes --> LUA["Redis EVAL: THROTTLER_INCREMENT_LUA_SCRIPT<br/>KEYS: [hitsKey, blockKey]"]
    LUA --> BLOCKED{"isBlocked == 1?"}
    BLOCKED -- Yes --> R429["429 Too Many Requests<br/>(timeToBlockExpire)"]
    BLOCKED -- No --> ALLOW
```

### Key Design Guarantees

1. **Atomic Check-Increment-Expire-Block**: `THROTTLER_INCREMENT_LUA_SCRIPT` executes `PTTL` (block check), `INCR`, `PEXPIRE` (with zombie-key `-1` protection), and optional lockout (`SET ... PX`) inside a single Redis Lua execution—eliminating race conditions across concurrent Cloud Run containers.
2. **Feature Flag, TLS & Graceful Degradation**: Controlled by `IS_THROTTLING_ENABLED_VIA_REDIS` (defaults to `true` across `common.base.sh`, `common.dev.sh`, `common.prod.sh`, and `env.validation.ts`). Production deployments enforce `rediss://` TLS in `REDIS_URL`. If disabled or if Redis encounters a transient network error, `ThrottlerStorageRedisService` logs a warning (`step: 'redis_throttler_fallback'`) and degrades seamlessly to process-local `ThrottlerStorageService` without dropping user traffic.
3. **Named Multi-Tier Policies & Restricted Exclusions**:
   - **Global Bypass**: `@SkipAllThrottles()` (`src/common/decorators/skip-all-throttles.decorator.ts`) is strictly limited to liveness probes (`GET /health`), Pub/Sub push ingestion, internal Cloud Scheduler jobs, and signature-verified webhooks (`/api/v1/webhooks/*`, `/api/v1/subscriptions/webhooks/google`). Note that `/ready` enforces a dedicated `@Throttle` (`10/1s`, `30/10s`, `100/60s`) rather than bypassing throttling.
   - **Modular Domain Policies**: Endpoint-specific limits are isolated into dedicated constant files (`auth-throttle.constants.ts`, `otp-throttle.constants.ts`, `payments-throttle.constants.ts`, `legal-throttle.constants.ts`, `sessions-throttle.constants.ts`), with `AUTH_STRICT_THROTTLE` also protecting `POST /api/v1/identities/lookup` and `POST /api/v1/users/me/export`.

---

## 🔒 Atomic Multi-Key Lua Scripting (`RedisService.eval()`)

For compound business invariants spanning multiple Redis keys (such as cooldowns + hourly quotas + payload storage), executing sequential `GET` / `SET` / `INCR` commands creates Time-Of-Check-To-Time-Of-Use (TOCTOU) race conditions and risks orphan keys without TTLs if a node crashes mid-sequence.

`RedisService.eval()` (`src/infrastructure/redis/redis.service.ts`) provides a centralized, error-logged wrapper for executing server-side Lua scripts atomically:

```typescript
async eval<T = unknown>(
  script: string,
  keys: string[],
  args: (string | number)[] = [],
): Promise<T | null>
```

### Canonical Pattern: Email OTP Rate Limiter (`EmailVerificationService`)

In `src/modules/identities/email/email-verification.service.ts`, `EMAIL_OTP_RATE_LIMIT_LUA_SCRIPT` verifies and commits 5 distinct Redis keys in a single round-trip:

```mermaid
sequenceDiagram
    autonumber
    participant Svc as EmailVerificationService
    participant RedisSvc as RedisService.eval()
    participant Redis as Redis Server (Lua Atomic VM)

    Svc->>RedisSvc: eval(EMAIL_OTP_RATE_LIMIT_LUA_SCRIPT, 5 KEYS, 5 ARGV)
    RedisSvc->>Redis: EVAL script 5 userCd emailCd userHr emailHr otpKey ...
    activate Redis
    Note over Redis: 1. Check KEYS[USER_COOLDOWN] & KEYS[EMAIL_COOLDOWN]<br/>2. Check KEYS[USER_HOURLY] & KEYS[EMAIL_HOURLY] < limit<br/>3. If any exceeded -> return [0, reason, count]<br/>4. Else: SET otpKey (EX otpTtl), SET cooldowns (EX cdTtl),<br/>   INCR hourly keys & ensure EXPIRE (hourlyWindow)
    Redis-->>RedisSvc: [1, "OK"] or [0, "USER_COOLDOWN" | "EMAIL_HOURLY_LIMIT"]
    deactivate Redis
    RedisSvc-->>Svc: Strongly typed EmailOtpRateLimitLuaTuple
```

#### Named Index Constants Convention

Because Lua arrays are 1-indexed and positional arguments easily drift during refactoring, scripts define canonical index maps (`EMAIL_OTP_LUA_KEY_INDICES` and `EMAIL_OTP_LUA_ARGV_INDICES`) interpolated directly into the Lua template rather than hardcoding `KEYS[1]` / `ARGV[4]`.
