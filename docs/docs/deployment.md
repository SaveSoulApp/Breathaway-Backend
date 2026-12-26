---
sidebar_position: 5
---

# Deployment Guide

This guide details the deployment pipeline, containerization strategy, and infrastructure setup for the BreathAway NestJS backend.

---

## 🐳 Containerization (Docker)

The application is containerized using a multi-stage Docker build process located in the root `Dockerfile`.

### Docker Architecture

1. **Base Stage (`node:22-slim`)**:
   - Standardizes the Node runtime environment.
   - Installs `openssl` (required by Prisma's query engine).
   - Installs `pnpm` globally.
2. **Builder Stage**:
   - Copies dependency manifest files (`package.json`, `pnpm-lock.yaml`) and database schemas.
   - Runs `pnpm install --frozen-lockfile` to install all dependencies.
   - Generates Prisma client types.
   - Compiles TypeScript into JavaScript (`pnpm build`).
   - Runs `pnpm prune --prod` to strip away unnecessary developer packages, leaving only production engines.
3. **Runner Stage**:
   - Inherits the clean Node base image.
   - Switches execution context to a secure, non-root user (`node`).
   - Copies _only_ the compiled code and pruned `node_modules`.
   - Exposes port `8080` (standard for GCP Cloud Run).
   - Executes the compiled javascript bundle: `node dist/main.js`.

---

## 🏗 Single-Artifact, Dual-Service Deployment

To achieve **complete segregation of concerns and least-privilege security**, a single deployment builds **one container image artifact** and deploys it to **two distinct Cloud Run services**:

```mermaid
flowchart TD
    BUILD["Cloud Build (Single Docker Artifact)<br/>backend-service:<git-commit>"]

    BUILD -->|"Deploy (Public API)"| PUB["backend-service<br/>SA: backend-service<br/>Ingress: all (Unauthenticated)<br/>CPU: 2 | RAM: 2Gi | Conc: 40<br/>Scale: 0-20 | CPU Boost: On"]
    BUILD -->|"Deploy (Internal Worker)"| MAINT["maintenance-service<br/>SA: maintenance-runner<br/>Ingress: all (No-Unauth / IAM)<br/>CPU: 2 | RAM: 2Gi | Conc: 20<br/>Scale: 0-3 | CPU Boost: On"]

    CLIENTS["Mobile & Web Clients"] --> PUB
    SCHEDULER["Cloud Scheduler (scheduler-invoker)"] --> MAINT
```

### Why Deploy Across Two Services?

1. **IAM Privilege Segregation**:
   - **`backend-service`**: Driven by `backend-service@<project>.iam.gserviceaccount.com`. Retains strictly least-privilege permissions: per-secret `roles/secretmanager.secretAccessor`, `roles/cloudsql.client`, per-topic `roles/pubsub.publisher`, `roles/cloudkms.cryptoKeyEncrypterDecrypter`, `roles/browser` (for Admin OIDC IAM checks), bucket-scoped `roles/storage.objectUser` on DSAR exports, self-scoped `roles/iam.serviceAccountTokenCreator`, and dataset-scoped `roles/bigquery.dataViewer` + `roles/bigquery.jobUser`.
   - **`maintenance-service`**: Driven by `maintenance-runner@<project>.iam.gserviceaccount.com`. Retains read-only `roles/secretmanager.secretAccessor` (without `roles/secretmanager.secretVersionAdder`), `roles/cloudsql.client`, and per-topic `roles/pubsub.publisher`.
2. **Resource & Scaling Segregation**:
   - **`backend-service`**: Scaled for responsive web traffic (`BACKEND_CONCURRENCY=40`, `BACKEND_MAX_INSTANCES=20`, `BACKEND_MIN_INSTANCES=0`).
   - **`maintenance-service`**: Configured with dedicated memory and isolated concurrency (`MAINTENANCE_CONCURRENCY=20`, `MAINTENANCE_MAX_INSTANCES=3`, `MAINTENANCE_MIN_INSTANCES=0`), ensuring that intensive batch sweeps and memory-heavy cron loops never degrade user-facing API performance or trigger out-of-memory container crashes on public traffic.
   - See the dedicated [Cloud Run & Database Performance Optimization Record](architecture/cloud-run-optimization.md) for full benchmark results and connection math.
3. **Perimeter Authentication**:
   - `backend-service` allows unauthenticated traffic (`--allow-unauthenticated`) for public mobile clients.
   - `maintenance-service` disallows unauthenticated traffic (`--no-allow-unauthenticated`). Only caller identities with `roles/run.invoker` (Cloud Scheduler's `scheduler-invoker` service account) can reach the container.

---

## 🚢 Deployment Orchestration

Releases to Google Cloud are managed by the unified deployment script `scripts/deploy/deploy.sh`, triggered via root `pnpm` commands:

```bash
# Full deployment to Staging / Dev environment (both services)
pnpm run deploy:dev

# Full deployment to Production environment (both services)
pnpm run deploy:prod
```

### Advanced CLI Deployment Flags

`scripts/deploy/deploy.sh` supports targeted deployments to minimize revision rollouts:

```bash
# Deploy only the public backend service:
./scripts/deploy/deploy.sh --env=dev --only-public

# Deploy only the internal maintenance worker:
./scripts/deploy/deploy.sh --env=dev --only-maintenance

# Skip deploying maintenance service when updating backend:
./scripts/deploy/deploy.sh --env=dev --no-maintenance

# Force image rebuild even if the Git commit tag already exists in Artifact Registry:
./scripts/deploy/deploy.sh --env=dev --force

# Skip resolving dynamic secret versions (fallback to unpinned :latest):
./scripts/deploy/deploy.sh --env=dev --no-pin-secrets
```

### 🔐 Dynamic Secret Version Pinning (INFRA-03)

During deployment, `scripts/deploy/deploy.sh` dynamically queries GCP Secret Manager and pins exact numeric versions to the new Cloud Run revision. This ensures 100% credential consistency across autoscaled instances and enables one-click rollbacks.

For comprehensive rotation protocols, dual-key migration recipes, and deprecation checklists, refer to the **[GCP Secret Rotation Runbook](./secret-rotation.md)**.

### Configuration, Security & Sizing Parameterization

Deployment configurations follow a modular single-source-of-truth pattern:

- **Shared Defaults & Invariants**: Defined in `scripts/deploy/common.base.sh` (e.g. `TRUST_PROXY_HOPS=1`, `IS_THROTTLING_ENABLED_VIA_REDIS=true`, `REQUIRED_PLATFORMS='["web"]'`, `GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS`, CPU/memory, database pool timeouts, pub/sub topics, `EMAIL_PROVIDERS`). Placeholder/dummy email secrets are omitted.
- **Environment Overrides**: Specified in `scripts/deploy/common.dev.sh` and `scripts/deploy/common.prod.sh` (e.g. `PROJECT_ID`, `NODE_ENV`, `CORS_ORIGINS`, `JWT_ISSUER`, `BACKEND_MAX_INSTANCES`, `SWAGGER_ENABLED`, `GCP_ADMIN_OIDC_AUDIENCE`, `REQUIRED_PLATFORMS`), which source `common.base.sh`.
- **Per-Service OIDC, Ingress, Cloud SQL & VPC Flags (`scripts/deploy/deploy.sh`)**:
  - `deploy.sh` scopes `GCP_OIDC_AUDIENCE` per Cloud Run service (`target_service_url`) rather than sharing a single multi-service audience.
  - Supports `BACKEND_INGRESS` (defaults to `all`; switch to `internal-and-cloud-load-balancing` when fronted by the ALB), `--add-cloudsql-instances` when `CLOUD_SQL_INSTANCE` is set, and `--network`/`--subnet`/`--vpc-egress` (`private-ranges-only` default) when `VPC_NETWORK` & `VPC_SUBNET` are configured.
  - In `NODE_ENV=production`, `SWAGGER_ENABLED` defaults to `'false'` (and `setupSwagger` hard-blocks in production), `GCP_PROJECT_ID` is required, and `REDIS_URL` must use TLS (`rediss://`).

```bash
# Shared Base (scripts/deploy/common.base.sh)
export BACKEND_CPU='2'
export BACKEND_MEMORY='2Gi'
export BACKEND_CONCURRENCY='40'
export TRUST_PROXY_HOPS='1'
export MAINTENANCE_CPU='2'
export MAINTENANCE_MEMORY='2Gi'
export MAINTENANCE_MAX_INSTANCES='3'
export MAINTENANCE_CONCURRENCY='20'

# Environment-Specific Scaling & Access (common.dev.sh vs common.prod.sh)
export BACKEND_MAX_INSTANCES='10'  # 10 for dev, 20 for prod
export SWAGGER_ENABLED='true'      # 'true' in dev, 'false' in prod
export REQUIRED_PLATFORMS='["web"]' # prod; dev adds ios,android,postman
```

---

## 🔄 GitHub Actions CI/CD Pipelines

Automated testing and Cloud Run deployments are orchestrated via `.github/workflows/`:

```mermaid
flowchart LR
    PUSH_DEV["Push / Merge to develop"] --> T_DEV["tests.yaml<br/>(Prisma, Prettier, ESLint, tsc, Jest, Migration Diff)"]
    T_DEV -->|"Pass"| ENV_DEV["GitHub Environment: Development"]
    ENV_DEV --> D_DEV["deploy-development.yaml<br/>verify-prisma-migrations -> WIF Auth -> deploy.sh --env=dev -> /health"]

    PUSH_MAIN["Push / Merge to main"] --> T_PROD["tests.yaml<br/>(Prisma, Prettier, ESLint, tsc, Jest, Migration Diff)"]
    T_PROD -->|"Pass + Approval Gate"| ENV_PROD["GitHub Environment: Production"]
    ENV_PROD --> D_PROD["deploy-production.yaml<br/>verify-prisma-migrations -> WIF Auth -> deploy.sh --env=prod -> /health & /ready"]
```

- **`.github/workflows/tests.yaml`**: Reusable Quality Gates workflow executing Prisma client generation, formatting, linting, type-checking, unit tests, and an ephemeral `postgres:16` Prisma migration check (`prisma migrate deploy` + `prisma migrate diff --exit-code` to block unmigrated `schema.prisma` edits). All GitHub Actions (`tests.yaml`, `deploy-development.yaml`, `deploy-production.yaml`, `cleanup-cloud-run.yaml`, `ai-pr-review.yml`) pin `uses:` references to immutable release commit SHAs, enforce scoped workflow `permissions`, and sanitize PR context environment variables (`ai-pr-review.yml`).
- **Workload Identity Federation (`scripts/setup/setup-wif.sh`)**: Grants least-privilege CI/CD roles (omitting project-wide `roles/storage.admin` and `roles/viewer`), scoping `roles/iam.serviceAccountUser` strictly to `backend-service` and `maintenance-runner`, scoping `roles/storage.objectAdmin` to `${PROJECT_ID}_cloudbuild`, and restricting the WIF attribute condition to `main`, `develop`, and `refs/tags/*`.
- **`.github/workflows/deploy-development.yaml`**: Auto-deploys `develop` merges to the `Development` environment after verifying that all Prisma migrations are applied (`verify-prisma-migrations` using `DATABASE_DIRECT_URL`), authenticating via Workload Identity Federation (`WIF_PROVIDER` / `WIF_SERVICE_ACCOUNT`), running `scripts/deploy/deploy.sh --env=dev`, and verifying `/health`.
- **`.github/workflows/deploy-production.yaml`**: Deploys `main` merges to the `Production` environment (gated by GitHub Environment reviewers) after verifying that all Prisma migrations are applied (`verify-prisma-migrations` using `DATABASE_DIRECT_URL`), running `scripts/deploy/deploy.sh --env=prod`, and verifying `/health` and `/ready`.

---

## 🏗 GCP Infrastructure & Multi-Environment Terraform

Infrastructure resources are managed declaratively using a reusable **Terraform** module inside `/terraform/modules/backend/` instantiated by isolated environment roots under `/terraform/environments/`:

- **Environment Roots**: `terraform/environments/dev/` (`terraform/environments/dev`) and `terraform/environments/prod/` (`terraform/environments/prod`) (each with isolated remote state `backend.tf` and `terraform.tfvars`).
- **`terraform/modules/backend/secrets.tf`**: Declares `local.secret_names` for Secret Manager resources.
- **`terraform/modules/backend/backend-iam.tf`**: Defines `backend-service` service account and its scoped per-secret `secretAccessor`, Cloud SQL, KMS, bucket-scoped DSAR Storage, dataset-scoped BigQuery, and per-topic Pub/Sub roles.
- **`terraform/modules/backend/load-balancer.tf`**: Opt-in External HTTPS Application Load Balancer + Cloud Armor WAF (`enable_load_balancer = true`, `api_domain`) with edge rate limiting (300 req/min) and OWASP Top 10 rules (`sqli`, `xss`, `rce`, `lfi`, `protocolattack`). Before restricting `BACKEND_INGRESS="internal-and-cloud-load-balancing"` (and setting `TRUST_PROXY_HOPS="2"`), route Pub/Sub and Cloud Scheduler targets through `api_domain` or internal VPC routing and tune WAF rules for signed webhook paths if needed.
- **`terraform/modules/backend/scheduler.tf`**: Declares `scheduler-invoker` and `maintenance-runner` (with read-only `secretAccessor`, Cloud SQL, and per-topic Pub/Sub publisher) service accounts and all automated Cloud Scheduler jobs targeting `maintenance-service` with Google OIDC authentication.
- **`terraform/modules/backend/pubsub.tf`**: Configures topics and OIDC push subscriptions back to Cloud Run.
- **`terraform/modules/backend/storage.tf`** & **`terraform/modules/backend/audit-logs.tf`**: Configures DSAR export GCS buckets (7-day retention), immutable legal archive GCS buckets (`${var.project_id}-legal-archive`, 7-year default WORM retention), and Cloud Logging sinks to BigQuery.
- **Secret Bootstrap Script**: `scripts/setup/setup-secrets.sh` idempotently creates all canonical secrets and applies environment metadata labels (`section`, `env`, `rotation`) via `--env=dev|prod` and `--dry-run`.
