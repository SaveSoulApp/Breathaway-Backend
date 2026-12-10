# Testing Guide (E2E & Load Tests)

This directory contains **end-to-end (E2E) integration suites** across all backend modules alongside **`k6` load testing scenarios** in [test/load/](./load/README.md).

Unit tests (`*.spec.ts`) live co-located inside `src/` and run via `pnpm run test`.

---

## Directory Layout

```text
test/
├── jest-e2e.json            # Jest E2E config (maxWorkers: 1, forceExit, globalSetup)
├── setup/
│   └── global-setup.ts      # Loads .env.test, normalises client/API keys, runs `prisma migrate deploy`
├── helpers/
│   ├── app-test.helper.ts   # Bootstraps NestJS app with InMemoryRedisClient & Firebase/PubSub/KMS/HTTP mocks
│   ├── db-cleanup.helper.ts # FK-safe cleanup helpers (`cleanupTestUsers`, etc.)
│   └── request.helper.ts    # Authenticated HTTP client helper (`authedRequest`)
├── load/                    # k6 load, stress, spike, and user-flow scenarios (see test/load/README.md)
└── <module>/*.e2e-spec.ts   # Per-module Supertest E2E suites
```

---

## How E2E Tests Work

1. **Global Bootstrap ([global-setup.ts](./setup/global-setup.ts))**:
   - Forces `TZ=UTC` to match [src/main.ts](../src/main.ts).
   - Reads `.env.test` (without overwriting variables already injected by CI or shell).
   - Normalises JSON-array `API_KEYS` and `CLIENT_IDS` into platform-keyed JSON objects (`ios`, `android`, `web`, `postman`) and sets safe test defaults for gateway/Supabase/OIDC env vars.
   - Executes `npx prisma migrate deploy` against the test PostgreSQL database.
2. **Application & External Dependency Doubles ([app-test.helper.ts](./helpers/app-test.helper.ts))**:
   - `createAuthTestApp(extraModules)` spins up a real NestJS HTTP app using the test PostgreSQL database while replacing external services (e.g., `InMemoryRedisClient` for Redis, mocked Firebase Auth/Messaging, Pub/Sub publisher, GCP Secret Manager, and outbound `HttpClientService` calls).
   - Provides helpers such as `mockPhoneFirebaseToken`, `mockEmailFirebaseToken`, `buildAdminAuthHeader`, and `authedRequest` ([request.helper.ts](./helpers/request.helper.ts)).
3. **Sequential Execution & Database Hygiene**:
   - [jest-e2e.json](./jest-e2e.json) sets `maxWorkers: 1` so E2E suites do not contend over shared PostgreSQL rows.
   - Suites clean up created fixtures in FK child-first order via [db-cleanup.helper.ts](./helpers/db-cleanup.helper.ts) (`cleanupTestUsers`, `cleanupOrphanedIdentities`, `cleanupTestSubscriptionPlans`, `cleanupTestTransactions`, `cleanupTestPaymentRoutes`).

---

## Running Tests

```bash
# Run all E2E suites sequentially against .env.test database
pnpm run test:e2e

# Run a single E2E test file or pattern
pnpm exec jest --config ./test/jest-e2e.json test/auth/auth.e2e-spec.ts

# Run k6 load tests (see test/load/README.md for flags and setup/cleanup)
pnpm run test:load:smoke
pnpm run test:load:pipeline
```
