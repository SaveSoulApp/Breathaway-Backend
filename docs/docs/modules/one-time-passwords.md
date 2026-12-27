---
sidebar_position: 11
---

# One-Time Passwords (OTP) Module

The `OneTimePasswordsModule` manages the lifecycle of OTP verification codes used for sign-in, account linking, and out-of-band social identity confirmation.

---

## 📋 Purpose & Responsibilities

- **OTP Generation**: Creates cryptographically secure numeric codes and human-readable slug tokens.
- **Natural Language Message Synthesis**: Synthesizes organic, high-entropy conversational message wrappers around tokens to avoid third-party bot/spam classification.
- **OTP Dispatch**: Routes generated tokens to delivery adapters or client payloads depending on the identity type.
- **Verification Logic**: Checks incoming tokens against active hashes in Redis, enforcing strict single-use atomic deletion and rate limiting thresholds.

---

## 🧠 Business Logic & Core Concepts

### 1. Cryptographically Secure Human-Readable "Slug" OTPs

Instead of using rigid numeric codes that look artificial when messaged over social media, the system generates 3-word kebab-case slugs (`adjective-adjective-noun`) using Node's CSPRNG **`crypto.randomInt`** over a filtered dictionary (`OTP_ADJECTIVES`, `OTP_NOUNS` from `random-word-slugs/dist/words`, avoiding the non-cryptographic `random-word-slugs` generator). This approach reduces manual typing errors while ensuring uniform cryptographic randomness.

### 2. Anti-Spam Natural Language Synthesis (`OtpMessageGenerator`)

When users send an OTP to BreathAway via Instagram Direct Message, rigid templates like `"Your verification code is 123456"` frequently trip Meta's anti-spam heuristics and automated bot shields.

To prevent message suppression and account blocks, `OtpMessageGenerator` (`src/modules/one-time-passwords/utils/otp-message-generator.util.ts`) dynamically constructs organic conversational messages using a combinatorial synthesizer:

- **Four Combinatorial Components**:
  1. **Intent / Greeting**: Conversational openers (e.g. `"Just registered on Breathaway."`, `"Setting up my profile today."`, `"Confirming my profile connection."`).
  2. **Transition**: Natural bridging phrases (e.g. `"Here is my"`, `"Sharing my"`, `"My details:"`).
  3. **Organic Reference Tag**: Replaces the word "code" with natural labels (e.g. `"profile tag: <slug>"`, `"reference key: <slug>"`, `"link tag: <slug>"`).
  4. **Closing**: Warm sign-offs (e.g. `"Looking forward to getting started!"`, `"Super pumped to explore Breathaway!"`).
- **Over 20,000 Unique Permutations**: Produces diverse phrasing across users.
- **Strict Forbidden Vocabulary**: Guaranteed invariant that generated text never contains `verify`, `verified`, `verification`, `verifying`, `code`, `codes`, or `app`, verified via automated regex property tests across 100 sample iterations.

### 3. Secure Storage (No Plaintext OTPs)

To prevent exploitation in the event of a cache breach:

- The plain-text OTP is **never persisted**.
- Upon generation, the OTP is hashed, and this hash is used as the Redis key (`otp:<hashed_value>`) containing the authenticated `userId`.
- Verification requires hashing the client's input and performing a lookup against the hashed key.

### 4. Rate Limiting & Atomic Consumption

- **Multi-Tier Throttling**:
  - `POST /api/v1/one-time-passwords/generate` is protected by `OTP_GENERATE_THROTTLE` (`short`: 1 req/1s, `medium`: 2 req/10s, `long`: 5 req/60s) to prevent generation spam and toll fraud.
  - `POST /api/v1/one-time-passwords/verify` is protected by `OTP_VERIFY_THROTTLE` (`short`: 2 req/1s, `medium`: 5 req/10s, `long`: 10 req/60s) to block dictionary attacks and brute-force token enumeration.
- **Redis Availability Requirement**: Both `generateAndStoreOtp` and `verifyAndConsumeOtp` fail closed with `503 ServiceUnavailableException` if Redis is not configured (`redisService.isConfigured === false`).
- **Sentinel Keys**: Before generating a new OTP, the system checks for a Redis sentinel key (`rate_limit:otp:${userId}`). If it exists, a `429 Too Many Requests` is thrown, enforcing strict per-user intervals (defined by `OTP_RATE_LIMIT_TTL`).
- **Atomic Single-Use Consumption (`GETDEL`)**: When an OTP is verified via `verifyAndConsumeOtp(plainOtp, expectedUserId)`, the controller binds `expectedUserId` from `@CurrentUserId()` (preventing cross-user OTP verification/consumption) and executes an atomic `redisService.getdel(redisKey)` operation, eliminating `GET`-then-`DEL` TOCTOU replay windows.

---

## 🛠 File & Class Definitions

### Controller

- **`OneTimePasswordsController` (`src/modules/one-time-passwords/one-time-passwords.controller.ts`)**: Handles sending and verifying OTP codes.
  - Route Prefix: `/api/v1/one-time-passwords` (`POST /generate`, `POST /verify`, both guarded by `JwtAuthGuard` with `@CurrentUserId()`)

### Service

- **`OneTimePasswordsService` (`src/modules/one-time-passwords/one-time-passwords.service.ts`)**: Implements generation, rate limiting, and matching validations.

### Utilities

- **`OtpMessageGenerator` (`src/modules/one-time-passwords/utils/otp-message-generator.util.ts`)**: High-entropy natural language synthesizer producing organic message copy that wraps slug tokens while strictly avoiding spam trigger words.
