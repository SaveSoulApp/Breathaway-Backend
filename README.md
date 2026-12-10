# BreathAway Backend

The backend infrastructure for the **BreathAway** application, built with [NestJS](https://nestjs.com/) v11 (TypeScript), [Prisma ORM](https://www.prisma.io/) (PostgreSQL), Redis, Supabase Realtime, and Google Cloud Platform (Cloud Run, Cloud SQL, Secret Manager, Pub/Sub, Cloud KMS, Cloud Storage, BigQuery, Cloud Scheduler).

---

## Core Capabilities & Architecture

- **Authentication & Sessions**: Firebase Auth token exchange, JWT access + rotating refresh token families backed by Redis caching (`JwtAuthCacheService`), session lineage tracking, and remote revocation.
- **Identities, Verification & Profiles**: Envelope-encrypted PII (`Cloud KMS` + `AES-256-GCM`) with deterministic `HMAC-SHA256` blind indexes, WhatsApp/Phone/Email/Instagram DM OTP workflows, and transparent decryption via `DecryptionInterceptor`.
- **Social Graph & Matching**: Credit-gated likes with timezone-anchored expiry windows, synchronous/asynchronous match resolution (`MatchResolverService`), mutual blocks, and unmatch/withdrawal lifecycle management.
- **Real-Time E2EE Chat**: Hybrid PostgreSQL + Supabase Realtime messaging using ES256 RLS JWTs (`SupabaseAuthService`) and wrapped per-room `AES-256-GCM` Data Encryption Keys.
- **Credits, Payments & Subscriptions**: Ledger-based credit accounting (`CREDIT` / `DEBIT` + bundle expiration), web checkouts via Razorpay and Cashfree with gateway routing and cron reconciliation, and mobile IAP verification/webhooks via Apple StoreKit 2 (JWS + x5c chain), Google Play Developer API, and RevenueCat.
- **Multi-Channel Notifications**: Decoupled domain events (`EventEmitter2` → Cloud Pub/Sub) dispatching In-App inbox feeds, FCM Push, cascading-failover Email (`SendGrid`, `Mailgun`, `Brevo`, `Resend`), and WhatsApp (`LiteApp`) with database-backed delivery tracking and backoff retries.
- **Compliance, Admin & Observability**: GDPR/CCPA DSAR encrypted ZIP exports (`GCS` V4 signed URLs + `BigQuery` audit queries), legal document consent versioning, OIDC-protected admin/reporting APIs, internal Cloud Scheduler jobs, and Pino structured JSON logs aligned with GCP Cloud Logging and Cloud Trace.

---

## Tech Stack

| Layer                     | Technology                                                                             |
| :------------------------ | :------------------------------------------------------------------------------------- |
| **Runtime & Framework**   | Node.js 22 (Docker) / 20.x (CI), NestJS v11, TypeScript                                |
| **Primary Database**      | PostgreSQL (via Prisma ORM `@prisma/client` + `@prisma/adapter-pg`)                    |
| **Realtime Chat**         | Supabase (`supabase_realtime` + PostgreSQL RLS policies)                               |
| **Cache & Rate Limiting** | Redis (`ioredis`)                                                                      |
| **Cloud Infrastructure**  | GCP Cloud Run, Cloud SQL, Secret Manager, KMS, Pub/Sub, Cloud Scheduler, GCS, BigQuery |
| **Package Manager & CI**  | `pnpm`, GitHub Actions (WIF OIDC), Terraform, Docker                                   |

---

## Repository Map

| Path                 | Documentation                                                                      | Purpose                                                                                      |
| :------------------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `src/`               | [AGENTS.md](./AGENTS.md), [Logger README](./src/core/logger/README.md)             | NestJS app bootstrap, shared core/infra layers, and 30 domain modules                        |
| `docs/`              | [docs/README.md](./docs/README.md)                                                 | Docusaurus architecture, engineering, and module documentation portal                        |
| `prisma/`            | [prisma/README.md](./prisma/README.md)                                             | Prisma schema, PostgreSQL migrations, and canonical seed script                              |
| `supabase/`          | [Realtime Setup SQL](./supabase/migrations/20261026133609_chat_realtime_setup.sql) | Supabase Realtime publication, RLS policies, and role grants (apply after Prisma migrations) |
| `scripts/`           | [scripts/README.md](./scripts/README.md)                                           | Cloud Run deployment, maintenance, load-test helpers, and setup/utility scripts              |
| `terraform/`         | [terraform/README.md](./terraform/README.md)                                       | GCP IAM, Secret Manager, Pub/Sub push subs, Cloud Scheduler, GCS, and BigQuery IaC           |
| `.github/workflows/` | [.github/workflows/README.md](./.github/workflows/README.md)                       | CI quality gates, dev/prod Cloud Run CD, AI PR review, and revision cleanup                  |
| `test/`              | [test/README.md](./test/README.md), [test/load/README.md](./test/load/README.md)   | E2E integration suites and `k6` load/stress test scenarios                                   |

---

## Local Setup & Development

### 1. Install Dependencies

Ensure `pnpm` (v10 in CI) and Node.js are installed, then run:

```bash
pnpm install
```

### 2. Local PostgreSQL (Optional via Docker)

Start a local PostgreSQL 15 container defined in [docker-compose.yml](./docker-compose.yml):

```bash
docker compose up -d
```

### 3. Environment Configuration

Environment files (`.env.development`, `.env.production`, `.env.test`) are gitignored and never committed. Runtime environment variables are validated at startup by Joi in [src/config/env.validation.ts](./src/config/env.validation.ts).

```bash
# Point .env symlink at development configuration
pnpm run syncenv:development
```

### 4. Prisma Client, Migrations & Seeding

```bash
# Generate Prisma client types
pnpm run generate:dev

# Create / apply local dev migrations (sets OPERATION_MODE=migration to use DIRECT_URL)
pnpm run migrate:local

# Seed subscription plans, regional pricing, payment gateway routes, and legal documents
pnpm run seed:dev

# Inspect database records in Prisma Studio
pnpm run studio:dev
```

See [prisma/README.md](./prisma/README.md) for deployment migrations (`migrate:dev`, `migrate:prod`) and Supabase Realtime/RLS ordering.

### 5. Run the Application

```bash
# Development mode (watch)
pnpm run start:dev

# Debug mode
pnpm run start:debug

# Production build and start
pnpm run build
pnpm run start:prod
```

---

## Code Quality, Testing & Load Testing

```bash
# Lint (includes custom rule: eslint-rules/no-missing-log-step.js enforcing `step` on service logs)
pnpm run lint

# Type-check & build
pnpm exec tsc --noEmit
pnpm run build

# Unit tests & coverage
pnpm run test
pnpm run test:cov

# E2E integration tests (reads .env.test via test/setup/global-setup.ts)
pnpm run test:e2e

# Full k6 user-flow load pipeline (setup -> k6 -> cleanup)
pnpm run test:load:pipeline
```

---

## Deployment

Deployments to GCP Cloud Run deploy both `backend-service` and `maintenance-service`:

```bash
# Deploy to Development
pnpm run deploy:dev

# Deploy to Production
pnpm run deploy:prod
```

Automated deployments run via GitHub Actions on pushes to `develop` and `main`. See [scripts/deploy/README.md](./scripts/deploy/README.md) and [.github/workflows/README.md](./.github/workflows/README.md).

---

## Documentation Site (Docusaurus)

Technical architecture guides, sequence diagrams, and module breakdowns live in [docs/](./docs):

```bash
# Start local docs dev server on port 3001
pnpm run docs:start

# Build static documentation site
pnpm run docs:build

# Serve built docs locally on port 3001
pnpm run docs:serve
```
