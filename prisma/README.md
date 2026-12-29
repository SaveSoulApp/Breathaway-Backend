# Prisma Schema, Migrations & Seeding

Manages the PostgreSQL database schema, migration history, and seed data for the BreathAway backend using Prisma ORM (`@prisma/client` + `@prisma/adapter-pg`).

> **Migration Safety Note:** Prisma only reads [prisma.config.ts](../prisma.config.ts), [schema.prisma](./schema.prisma), [seed.ts](./seed.ts), and [migrations/](./migrations). Never add non-migration files inside `migrations/`, and never edit committed `migration.sql` files or [migration_lock.toml](./migrations/migration_lock.toml) by hand after they have been applied.

---

## Files in This Directory

| Path                             | Purpose                                                                                                                              |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| [schema.prisma](./schema.prisma) | Canonical PostgreSQL schema (`prisma-client-js` generator) covering all backend models and enums                                     |
| [migrations/](./migrations)      | Sequential SQL migrations + `migration_lock.toml` (`provider = "postgresql"`)                                                        |
| [seed.ts](./seed.ts)             | Idempotent seed script using `PrismaPg` (`pg` pool) for plans, regional prices, payment gateway routes, and baseline legal documents |

---

## Dual Connection URL Resolution (`DATABASE_URL` vs `DIRECT_URL`)

[prisma.config.ts](../prisma.config.ts) switches datasources based on `OPERATION_MODE`:

- **Runtime / Client generation (`OPERATION_MODE` unset)**: Uses `DATABASE_URL` (pooled connection, e.g. Cloud SQL / PgBouncer).
- **Schema migrations (`OPERATION_MODE=migration`)**: Uses `DIRECT_URL` to bypass connection poolers for DDL locking and advisory locks.

The `package.json` scripts configure this automatically and symlink `.env` to the target environment file:

```bash
# Regenerate @prisma/client after schema changes
pnpm run generate:dev
# or: pnpm run generate:prod

# Local development: create & apply a new migration (sets OPERATION_MODE=migration)
pnpm run migrate:local

# Apply already-committed migrations to Dev or Prod databases
pnpm run migrate:dev
pnpm run migrate:prod

# Run idempotent seed data (uses DIRECT_URL if set, else DATABASE_URL)
pnpm run seed:dev
pnpm run seed:prod

# Open Prisma Studio
pnpm run studio:dev
```

---

## What `seed.ts` Populates

[seed.ts](./seed.ts) runs upserts across four baseline tables so repeated runs are safe:

1. **Subscription Plans (`seedSubscriptionPlans`)**: Canonical plans (`Gold Plan`, `Silver Plan`, `Basic Plan`).
2. **Regional Pricing (`seedSubscriptionPlanPrices`)**: Localized currency/country prices linked to each plan (`IN`/`INR` and `US`/`USD` fallback tiers).
3. **Payment Gateway Routes (`seedPaymentGatewayRoutes`)**: Priority-ordered country/amount routing rules (`IN`: `Razorpay` step 1, `Cashfree` step 2; `US`: `Razorpay` step 1).
4. **Legal Documents (`seedLegalDocuments`)**: Active baseline versions (`TERMS_OF_SERVICE`, `PRIVACY_POLICY`, `CANCELLATION_POLICY`). Replace the placeholder empty-string SHA-256 hashes in `seed.ts` with real snapshot hashes (generated via `scripts/utils/publish-legal-doc.mjs --upload --seed-snippet`) before running `pnpm run seed:prod`.

---

## TypeScript 5.7+ & Prisma 7 `Bytes` Augmentation (`src/types/prisma-bytes.d.ts`)

PostgreSQL `BYTEA` columns (`Bytes @db.ByteA` for cryptographic hashes and encrypted payloads) compile under Prisma Client v7 as `ReturnType<Uint8Array['slice']>` (`Uint8Array<ArrayBuffer>`), whereas TypeScript 5.7+ / Node.js 22 types model `Buffer` as `Uint8Array<ArrayBufferLike>`. Without an adapter, passing Node `Buffer` values to Prisma `Bytes` fields raises `TS2322`.

- [src/types/prisma-bytes.d.ts](../src/types/prisma-bytes.d.ts) (`@techdebt TS57-PRISMA7-BYTES-AUGMENTATION`) globally widens `Uint8Array.slice` to `Uint8Array<ArrayBufferLike>` across the TypeScript project so `Buffer` inputs compile cleanly.
- Remove that declaration file once Prisma Client widens `Bytes` to accept `Uint8Array<ArrayBufferLike>` natively.

---

## Supabase Realtime & RLS Ordering

PostgreSQL tables `ChatRoom` and `Message` are owned by Prisma DDL, while Supabase Realtime publication, Row-Level Security policies, and `service_role` / `authenticated` grants live in [supabase/migrations/20261026133609_chat_realtime_setup.sql](../supabase/migrations/20261026133609_chat_realtime_setup.sql).

- **Always run Prisma migrations first** before applying the Supabase SQL script so `ChatRoom` and `Message` exist before policies and `ALTER PUBLICATION supabase_realtime` run.
