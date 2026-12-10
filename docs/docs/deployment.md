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
   - **`backend-service`**: Driven by `backend-service@<project>.iam.gserviceaccount.com`. Retains strictly read-only access to Secret Manager (`roles/secretmanager.secretAccessor`). Even if the public API suffers an exploit, the attacker cannot add or mutate secrets.
   - **`maintenance-service`**: Driven by `maintenance-runner@<project>.iam.gserviceaccount.com`. Possesses elevated permissions to rotate secrets (`roles/secretmanager.secretVersionAdder` scoped to specific secrets like `access-token-instagram`).
2. **Resource & Scaling Segregation**:
   - **`backend-service`**: Scaled for responsive web traffic (`BACKEND_CONCURRENCY=40`, `BACKEND_MAX_INSTANCES=20`, `BACKEND_MIN_INSTANCES=0`).
   - **`maintenance-service`**: Configured with dedicated memory and isolated concurrency (`MAINTENANCE_CONCURRENCY=20`, `MAINTENANCE_MAX_INSTANCES=3`, `MAINTENANCE_MIN_INSTANCES=0`), ensuring that intensive batch sweeps and memory-heavy cron loops never degrade user-facing API performance or trigger out-of-memory container crashes on public traffic.
   - See the dedicated [Cloud Run & Database Performance Optimization Record](architecture/cloud-run-optimization.md) for full benchmark results and connection math.
3. **Perimeter Authentication**:
   - `backend-service` allows unauthenticated traffic (`--allow-unauthenticated`) for public mobile clients.
   - `maintenance-service` disallows unauthenticated traffic (`--no-allow-unauthenticated`). Only caller identities with `roles/run.invoker` (Cloud Scheduler's `scheduler-invoker` service account) can reach the container.

---

## 🚢 Deployment Orchestration

Releases to Google Cloud are managed by the unified deployment script [`scripts/deploy/deploy.sh`](file:///scripts/deploy/deploy.sh), triggered via root `pnpm` commands:

```bash
# Full deployment to Staging / Dev environment (both services)
pnpm run deploy:dev

# Full deployment to Production environment (both services)
pnpm run deploy:prod
```

### Advanced CLI Deployment Flags

[`scripts/deploy/deploy.sh`](file:///scripts/deploy/deploy.sh) supports targeted deployments to minimize revision rollouts:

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

### Configuration & Sizing Parameterization

Deployment configurations follow a modular single-source-of-truth pattern:

- **Shared Defaults & Invariants**: Defined in [`scripts/deploy/common.base.sh`](file:///scripts/deploy/common.base.sh) (e.g. CPU, memory, database pool timeouts, pub/sub topics, default country code, email failover priority chain `EMAIL_PROVIDERS`).
- **Environment Overrides**: Specified in [`scripts/deploy/common.dev.sh`](file:///scripts/deploy/common.dev.sh) and [`scripts/deploy/common.prod.sh`](file:///scripts/deploy/common.prod.sh) (e.g. `PROJECT_ID`, `NODE_ENV`, `CORS_ORIGINS`, `JWT_ISSUER`, `MAX_INSTANCES`, `SWAGGER_ENABLED`), which source `common.base.sh`.

```bash
# Shared Base (scripts/deploy/common.base.sh)
export CPU='2'
export MEMORY='2Gi'
export CONCURRENCY='160'
export MAINTENANCE_CPU='2'
export MAINTENANCE_MEMORY='2Gi'
export MAINTENANCE_MAX_INSTANCES='5'
export MAINTENANCE_CONCURRENCY='80'

# Environment-Specific Scaling (common.dev.sh vs common.prod.sh)
export MAX_INSTANCES='10'  # 10 for dev, 20 for prod
```

---

## 🔄 GitHub Actions CI/CD Pipelines

Automated testing and Cloud Run deployments are orchestrated via `.github/workflows/`:

```mermaid
flowchart LR
    PUSH_DEV["Push / Merge to develop"] --> T_DEV["tests.yaml<br/>(Prisma, Prettier, ESLint, tsc, Jest)"]
    T_DEV -->|"Pass"| ENV_DEV["GitHub Environment: Development"]
    ENV_DEV --> D_DEV["deploy-development.yaml<br/>WIF Auth -> deploy.sh --env=dev -> /health"]

    PUSH_MAIN["Push / Merge to main"] --> T_PROD["tests.yaml<br/>(Prisma, Prettier, ESLint, tsc, Jest)"]
    T_PROD -->|"Pass + Approval Gate"| ENV_PROD["GitHub Environment: Production"]
    ENV_PROD --> D_PROD["deploy-production.yaml<br/>WIF Auth -> deploy.sh --env=prod -> /health"]
```

- **[`tests.yaml`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/.github/workflows/tests.yaml)**: Reusable Quality Gates workflow executing Prisma client generation, formatting, linting, type-checking, and unit tests.
- **[`deploy-development.yaml`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/.github/workflows/deploy-development.yaml)**: Auto-deploys `develop` merges to the `Development` environment using Workload Identity Federation (`WIF_PROVIDER` / `WIF_SERVICE_ACCOUNT`), runs `scripts/deploy/deploy.sh --env=dev`, and verifies `/health`.
- **[`deploy-production.yaml`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/.github/workflows/deploy-production.yaml)**: Deploys `main` merges to the `Production` environment (gated by GitHub Environment reviewers), runs `scripts/deploy/deploy.sh --env=prod`, and verifies `/health`.

---

## 🏗 GCP Infrastructure & Multi-Environment Terraform

Infrastructure resources are managed declaratively using a reusable **Terraform** module inside `/terraform/modules/backend/` instantiated by isolated environment roots under `/terraform/environments/`:

- **Environment Roots**: [`terraform/environments/dev/`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/environments/dev) and [`terraform/environments/prod/`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/environments/prod) (each with isolated remote state `backend.tf` and `terraform.tfvars`).
- **[`terraform/modules/backend/secrets.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/secrets.tf)**: Declares `local.secret_names` for Secret Manager resources.
- **[`terraform/modules/backend/backend-iam.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/backend-iam.tf)**: Defines `backend-service` service account and its per-secret `secretAccessor`, Cloud SQL, KMS, Storage, and Pub/Sub roles.
- **[`terraform/modules/backend/scheduler.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/scheduler.tf)**: Declares `scheduler-invoker` and `maintenance-runner` service accounts and all automated Cloud Scheduler jobs targeting `maintenance-service` with Google OIDC authentication.
- **[`terraform/modules/backend/pubsub.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/pubsub.tf)**: Configures topics and OIDC push subscriptions back to Cloud Run.
- **[`terraform/modules/backend/storage.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/storage.tf)** & **[`audit-logs.tf`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/terraform/modules/backend/audit-logs.tf)**: Configures DSAR export GCS buckets (7-day retention) and Cloud Logging sinks to BigQuery.
- **Secret Bootstrap Script**: [`scripts/setup/setup-secrets.sh`](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/scripts/setup/setup-secrets.sh) idempotently creates all canonical secrets and applies environment metadata labels (`section`, `env`, `rotation`) via `--env=dev|prod` and `--dry-run`.
