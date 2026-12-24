# GitHub Actions Workflows

Automated CI/CD, AI pull-request review, and scheduled GCP maintenance workflows for the BreathAway backend.

All cloud-interacting workflows use **Node 24 Action runtime** (`FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true`) and authenticate to Google Cloud via keyless **Workload Identity Federation (WIF)** (`id-token: write`).

---

## Workflows Inventory

| Workflow                            | File                                                 | Triggers                                                    | Purpose                                                                                                                                                                                                              |
| :---------------------------------- | :--------------------------------------------------- | :---------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI — Lint, Type-check & Tests**   | [tests.yaml](./tests.yaml)                           | PRs to `main`, `master`, `develop`; `workflow_call`; manual | Runs `prisma generate`, ESLint, `tsc --noEmit`, `nest build`, Jest unit tests with coverage, and a `postgres:16` Prisma migration/schema-sync check (`migrate deploy` + `migrate diff`)                              |
| **CD — Deploy to Development**      | [deploy-development.yaml](./deploy-development.yaml) | Push to `develop`; manual                                   | Runs `tests.yaml` quality gates, verifies Prisma migrations (`prisma migrate status`), deploys `backend-service` & `maintenance-service` to Dev Cloud Run, verifies `/health`                                        |
| **CD — Deploy to Production**       | [deploy-production.yaml](./deploy-production.yaml)   | Push to `main`; manual                                      | Runs `tests.yaml` quality gates, verifies Prisma migrations (`prisma migrate status`), deploys both services to Prod Cloud Run (gated by `Production` GitHub Environment reviewers), verifies `/health` and `/ready` |
| **AI PR Review**                    | [ai-pr-review.yml](./ai-pr-review.yml)               | PR `opened` / `reopened`; manual                            | Generates sanitized git diff (`<= 900 KB`, excluding lockfiles/tests/build artifacts), calls Gemini (`gemini-3.1-flash-lite`), and updates the PR description between `<!-- ai-pr-review-start/end -->` markers      |
| **Cleanup Old Cloud Run Revisions** | [cleanup-cloud-run.yaml](./cleanup-cloud-run.yaml)   | Cron (`0 2 * * 0`, Sundays 02:00 UTC); manual               | Runs [scripts/maintenance/cleanup-cloud-run.py](../../scripts/maintenance/cleanup-cloud-run.py) against `Development` environment                                                                                    |

---

## Deployment Flow

```text
PR opened ──────────────────────► tests.yaml (Lint, tsc, Build, Jest, Prisma migrate deploy + diff)
                                      + ai-pr-review.yml (PR review block in body)

Push to develop / main ─────────► tests.yaml (Quality Gates)
                                      │
                                      ▼ (requires pass + Environment approval)
                                  verify-prisma-migrations (prisma migrate status)
                                      │
                                      ▼ (all migrations applied)
                                  google-github-actions/auth@v2 (WIF OIDC)
                                      │
                                      ▼
                                  scripts/deploy/deploy.sh --env=<dev|prod>
                                      │
                                      ▼
                                  curl --fail --retry 5 .../health
```

---

## Required GitHub Secrets & Environments

### Environments

- **`Development`**: Used by [deploy-development.yaml](./deploy-development.yaml) and [cleanup-cloud-run.yaml](./cleanup-cloud-run.yaml).
- **`Production`**: Used by [deploy-production.yaml](./deploy-production.yaml); configure **Required reviewers** in GitHub Settings → Environments to enforce manual release approval after `tests.yaml` passes.

### Environment / Repository Secrets

| Secret                | Used By                                             | Purpose                                                                                                                                       |
| :-------------------- | :-------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| `WIF_PROVIDER`        | `deploy-*.yaml`, `cleanup-cloud-run.yaml`           | Full Workload Identity Provider resource name (`projects/.../locations/global/workloadIdentityPools/.../providers/...`)                       |
| `WIF_SERVICE_ACCOUNT` | `deploy-*.yaml`, `cleanup-cloud-run.yaml`           | Target GCP service account email impersonated via OIDC                                                                                        |
| `DATABASE_DIRECT_URL` | `deploy-development.yaml`, `deploy-production.yaml` | Environment-scoped direct PostgreSQL URL (Session mode `:5432`) used by `prisma migrate status` before deploying (`OPERATION_MODE=migration`) |
| `GEMINI_API_KEY`      | `ai-pr-review.yml`                                  | Gemini API key sent via `x-goog-api-key` header for automated PR reviews                                                                      |
| `GITHUB_TOKEN`        | `ai-pr-review.yml`                                  | Built-in workflow token (`pull-requests: write`) used to read PR metadata and update the PR body                                              |

---

## Operational Notes

- **`tests.yaml` Dummy `DATABASE_URL`**: [prisma.config.ts](../../prisma.config.ts) evaluates `DATABASE_URL` when loaded, even for `prisma generate`. `tests.yaml` injects `postgresql://ci:ci@localhost:5432/ci` solely so type generation succeeds without a live DB.
- **Concurrency Cancellation**: Pull-request CI (`tests.yaml`) and `ai-pr-review.yml` set `cancel-in-progress: true` per branch/PR to avoid wasted runs; `deploy-development.yaml` and `deploy-production.yaml` set `cancel-in-progress: false` so an active Cloud Run rollout is never aborted mid-deploy.
- **Manual AI Review Re-Run**: To avoid burning tokens on every push, `ai-pr-review.yml` runs only on `opened`/`reopened`. Re-run it manually via **Actions → AI PR Review → Run workflow** from the PR branch.
