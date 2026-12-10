# Load Test Scripts (`scripts/load-test/`)

Provisioning and atomic cleanup scripts supporting the **Grafana k6** load-testing suite in [`test/load/`](../../test/load/README.md).

---

## Files

| File                         | Purpose                                                                                            |
| :--------------------------- | :------------------------------------------------------------------------------------------------- |
| [`setup.ts`](./setup.ts)     | Seeds encrypted benchmark user accounts, verified phone identities, credits, and 15m JWT manifests |
| [`cleanup.ts`](./cleanup.ts) | Atomically deletes all seeded benchmark users and child records in FK-safe order                   |

---

## End-to-End Pipeline

```mermaid
flowchart LR
    SETUP["pnpm run test:load:setup<br/>(setup.ts)"] --> MANIFEST["Writes test/load/.test-session.json<br/>(JWTs + clientHeaders + userIds)"]
    MANIFEST --> K6["k6 run test/load/scenarios/user-flow.js"]
    K6 --> CLEAN["pnpm run test:load:cleanup<br/>(cleanup.ts)"]
```

Or run the entire lifecycle automatically (cleaning up even if k6 exits non-zero):

```bash
pnpm run test:load:pipeline
```

---

## 1. `setup.ts` (Provisioning)

### What It Does

1. **Production Safety Guard (`assertSafeEnvironment`)**: Aborts immediately if `NODE_ENV=production`, `DEPLOYMENT_ENV=prod|production`, or `DATABASE_URL` / `DIRECT_URL` contains `prod` / `production` (unless `ALLOW_DANGEROUS_LOAD_TEST_ON_PRODUCTION=true` is explicitly exported).
2. **Pool Sizing Advisory**: Warns if `LOAD_TEST_USERS > DB_POOL_MAX * 2` so connection pool contention does not skew benchmark results.
3. **Deterministic Benchmark Accounts**: Creates (or re-credits) `N` users with synthetic phone numbers `+912222000001` .. `+912222<suffix>`, profiles (`LoadTest_User_<i>`), `100` admin credits, and KMS/HMAC-encrypted `Identity` records using `IdentityCryptoService`.
4. **JWT & Header Manifest**: Mints 15-minute access tokens (`JWT_SECRET`, `JWT_AUDIENCE`, `JWT_ISSUER`), extracts valid `x-api-key`, `x-client-id`, `x-user-agent`, `x-device-id`, and `x-timezone` headers from `API_KEYS` / `CLIENT_IDS` (or `API_KEY` / `CLIENT_ID`), and writes [`test/load/.test-session.json`](../../test/load/.test-session.json).

### Environment Variables & Usage

```bash
# Default: creates 20 benchmark users
pnpm run test:load:setup

# Custom user count and pool ceiling
LOAD_TEST_USERS=50 DB_POOL_MAX=50 pnpm run test:load:setup
```

---

## 2. `cleanup.ts` (Teardown)

### What It Does

1. **Production Safety Guard**: Enforces the same `assertSafeEnvironment` protection before touching the database.
2. **Dual Target Discovery**: Collects user/identity IDs from `test/load/.test-session.json` **plus** a defensive database scan for `UserProfile.firstName` starting with `LoadTest_` or `AuthCredential.valueMasked` containing `2222` (in case the manifest was deleted).
3. **Atomic FK-Ordered Cascade (`CLEANUP_STEPS`)**: Executes an atomic Prisma `$transaction` (60s timeout) deleting child rows before parent records across:
   `PaymentOrder` → `Notification` → `Transaction` → `UserSubscription` → `Message` → `ChatRoom` → `Match` → `Block` → `Like` → `CreditLedger` → `Device` → `UserSession` → `NotificationPreference` → `ConsentLedger` → `UserProfile` → `AuthCredential` → `DsarExport` → `Identity` → `User`.
4. Deletes `test/load/.test-session.json`.

```bash
pnpm run test:load:cleanup
```
