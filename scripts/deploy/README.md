# Deployment Scripts (`scripts/deploy/`)

Orchestrates the **Single-Artifact, Dual-Service** build and deployment pipeline to Google Cloud Run (`backend-service` and `maintenance-service`).

---

## Files

| File                                       | Role                                                                                                                              |
| :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------- |
| [`deploy.sh`](./deploy.sh)                 | Main CLI orchestrator: validates config, builds Docker image via Cloud Build, pins Secret Manager versions, and deploys Cloud Run |
| [`common.base.sh`](./common.base.sh)       | Shared defaults and invariants (region, sizing, DB pool timeouts, mail/WhatsApp/PubSub configs)                                   |
| [`common.dev.sh`](./common.dev.sh)         | Development overrides (`breathaway-development`, `SWAGGER_ENABLED=true`, `REQUIRED_PLATFORMS` with `postman`, `max-instances=10`) |
| [`common.prod.sh`](./common.prod.sh)       | Production overrides (`breathaway`, `SWAGGER_ENABLED=false`, `REQUIRED_PLATFORMS` without `postman`, `max-instances=20`)          |
| [`common.secrets.sh`](./common.secrets.sh) | Canonical Secret Manager IDs (`SECRET_*`) and `COMMON_SECRETS` Cloud Run environment mappings                                     |

> [!NOTE]
> [`scripts/deploy.sh`](../deploy.sh) is a backward-compatible forwarding shim that invokes `scripts/deploy/deploy.sh "$@"`.

---

## Execution Flow

```mermaid
flowchart TD
    START["deploy.sh --env=dev|prod"] --> SRC["Source common.&lt;env&gt;.sh -> common.base.sh + common.secrets.sh"]
    SRC --> TAG["Resolve git rev-parse --short HEAD"]
    TAG --> CHECK{"Image exists in Artifact Registry<br/>and --force not set?"}
    CHECK -- No --> BUILD["gcloud builds submit --machine-type=e2-highcpu-8"]
    CHECK -- Yes --> SECRETS
    BUILD --> SECRETS["resolve_secret_versions()<br/>ParallelSecret Manager version lookup"]
    SECRETS --> PUB{"Deploy public<br/>backend-service?"}
    PUB -- Yes --> DEPLOY_PUB["Deploy backend-service<br/>--allow-unauthenticated, SA: backend-service"]
    PUB -- No --> MAINT
    DEPLOY_PUB --> MAINT{"Deploy internal<br/>maintenance-service?"}
    MAINT -- Yes --> DEPLOY_MAINT["Deploy maintenance-service<br/>--no-allow-unauthenticated, SA: maintenance-runner"]
    MAINT -- No --> DONE["Deployment Complete"]
    DEPLOY_MAINT --> DONE
```

---

## Usage & CLI Flags

From the repository root:

```bash
# Via pnpm scripts
pnpm run deploy:dev
pnpm run deploy:prod

# Direct invocation with targeted flags
bash scripts/deploy/deploy.sh --env=dev --only-public
bash scripts/deploy/deploy.sh --env=dev --only-maintenance
bash scripts/deploy/deploy.sh --env=prod --no-maintenance
bash scripts/deploy/deploy.sh --env=dev --force --no-pin-secrets
```

| Flag                      | Default | Description                                                                |
| :------------------------ | :-----: | :------------------------------------------------------------------------- |
| `--env=<dev\|prod>`, `-e` |  `dev`  | Target environment (`common.dev.sh` or `common.prod.sh`)                   |
| `--force`                 | `false` | Force Cloud Build rebuild even if `<image>:<git-short-sha>` already exists |
| `--only-public`           | `false` | Deploy only `backend-service`                                              |
| `--only-maintenance`      | `false` | Deploy only `maintenance-service`                                          |
| `--no-maintenance`        | `false` | Skip deploying `maintenance-service`                                       |
| `--no-pin-secrets`        | `false` | Skip resolving numeric Secret Manager versions; mount `:latest` directly   |
| `--help`, `-h`            |    —    | Print usage summary                                                        |

---

## Key Design Details

1. **Dynamic Secret Version Pinning**: By default, `resolve_secret_versions()` queries `gcloud secrets versions describe latest` in parallel for every entry in `COMMON_SECRETS` and pins the exact numeric version to the Cloud Run revision (`ENV_VAR=secret-name:version`). Legacy removed secrets (`PUBSUB_VERIFICATION_TOKEN`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`) are explicitly stripped via `--remove-secrets`.
2. **Comma-Safe Env Serialization**: `build_env_vars_string()` uses Cloud Run's `^~^` custom delimiter so JSON arrays and comma-separated values (e.g. `CORS_ORIGINS`, `REQUIRED_PLATFORMS`, `GCP_OIDC_AUDIENCE`, `GCP_ADMIN_OIDC_AUDIENCE`) pass through safely.
3. **Dynamic OIDC Audience Discovery**: `build_env_vars_string()` queries the live `backend-service` and `maintenance-service` Cloud Run URLs and sets `GCP_OIDC_AUDIENCE` automatically when both services exist.
4. **Cross-Layer Secret Sync**: Whenever adding or removing a secret in `common.secrets.sh`, keep [`GcpSecretName`](../../src/common/enums/gcp-secret-name.enum.ts), [`terraform/modules/backend/secrets.tf`](../../terraform/modules/backend/secrets.tf), and [`scripts/setup/setup-secrets.sh`](../setup/setup-secrets.sh) synchronized.
5. **Cloud Run Probes (`--startup-probe` vs. `--liveness-probe`)**:
   - **Startup Probe (`/ready`)**: Always enabled on deploy (`initialDelaySeconds=2, periodSeconds=3, failureThreshold=10`) so new revisions verify PostgreSQL and Redis readiness once during container boot before receiving traffic.
   - **Liveness Probe (`/health`)**: Controlled by `ENABLE_LIVENESS_PROBE` (currently `'false'` in `common.base.sh`, `common.dev.sh`, and `common.prod.sh` to suppress periodic `/health` probe traffic). When `'false'`, `deploy.sh` passes `--liveness-probe=""` to clear any existing liveness probe on Cloud Run. Set `ENABLE_LIVENESS_PROBE='true'` before production hardening/launch so Cloud Run automatically restarts containers with a wedged event loop or excessive memory usage.
