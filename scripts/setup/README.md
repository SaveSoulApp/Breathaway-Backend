# Setup Scripts (`scripts/setup/`)

One-time and idempotent infrastructure bootstrap scripts for configuring GCP Secret Manager inventories and GitHub Actions Workload Identity Federation (WIF).

---

## Files

| File                                     | Purpose                                                                                                       |
| :--------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| [`setup-secrets.sh`](./setup-secrets.sh) | Idempotently creates all canonical Secret Manager secrets and applies `section`, `env`, and `rotation` labels |
| [`setup-wif.sh`](./setup-wif.sh)         | Provisions passwordless OIDC authentication (WIF Pool, Provider, and IAM bindings) for GitHub Actions         |

---

## 1. `setup-secrets.sh`

Sources [`scripts/deploy/common.<env>.sh`](../deploy/README.md) and [`scripts/deploy/common.secrets.sh`](../deploy/common.secrets.sh) to provision every secret required by Cloud Run without storing secret values in code.

### Workflow

```mermaid
flowchart LR
    LOAD["Source common.&lt;env&gt;.sh + common.secrets.sh"] --> GUARD["Assert SECRETS_SPEC count == COMMON_SECRETS count"]
    GUARD --> DRY{"--dry-run?"}
    DRY -- Yes --> PRINT["Print secret IDs & labels"]
    DRY -- No --> ENABLE["Enable secretmanager.googleapis.com"]
    ENABLE --> LOOP{"Secret exists?"}
    LOOP -- Yes --> UPDATE["gcloud secrets update --update-labels"]
    LOOP -- No --> CREATE["gcloud secrets create --replication-policy=automatic --labels"]
```

### Usage

```bash
# Preview secret IDs and metadata labels without mutating GCP
bash scripts/setup/setup-secrets.sh --env=dev --dry-run

# Create missing secrets and update labels in dev or prod
bash scripts/setup/setup-secrets.sh --env=dev
bash scripts/setup/setup-secrets.sh --env=prod
```

| Flag                      | Default | Description                                        |
| :------------------------ | :-----: | :------------------------------------------------- |
| `--env=<dev\|prod>`, `-e` |  `dev`  | Target environment (`dev` or `prod`)               |
| `--dry-run`               | `false` | Print planned secret IDs and labels without writes |
| `--help`, `-h`            |    —    | Show usage information                             |

> [!IMPORTANT]
>
> - **Required IAM Permissions**: Running `setup-secrets.sh` against GCP requires **`roles/secretmanager.admin`** (or `secretmanager.secrets.create` + `secretmanager.secrets.update`). Note that `setup-wif.sh` intentionally grants GitHub Actions only `roles/secretmanager.viewer`, and Terraform grants Cloud Run `backend-service` least-privilege `roles/secretmanager.secretAccessor` — CI/CD cannot create new Secret Manager containers unless an operator runs `setup-secrets.sh` with admin permissions.
> - **Values Are Manual**: `setup-secrets.sh` creates secret containers and labels only—it does **not** populate secret values. Add secret versions manually after creation:
>
> ```bash
> printf '%s' '<VALUE>' | gcloud secrets versions add <secret-id> --data-file=- --project=<PROJECT_ID>
> ```
>
> - **Internal Drift Check**: Asserts `${#SECRETS_SPEC[@]} == ${#COMMON_SECRETS[@]}` inside `common.secrets.sh` so new secrets added to `COMMON_SECRETS` always have matching labels in `SECRETS_SPEC` (keep synchronized with `src/common/enums/gcp-secret-name.enum.ts` and `terraform/modules/backend/secrets.tf`).

---

## 2. `setup-wif.sh`

Configures keyless OIDC authentication between GitHub Actions (`SaveSoulApp/Breathaway-Backend`) and Google Cloud Platform.

### What It Provisions

1. Enables `iamcredentials`, `cloudresourcemanager`, `run`, `cloudbuild`, and `artifactregistry` APIs.
2. Creates service account `github-actions-cloud-run@<PROJECT_ID>.iam.gserviceaccount.com` and grants CI/CD deployment roles (`roles/run.admin`, `roles/artifactregistry.writer`, `roles/cloudbuild.builds.editor`, `roles/iam.serviceAccountUser`, `roles/storage.admin`, `roles/secretmanager.viewer`, `roles/logging.viewer`, `roles/serviceusage.serviceUsageConsumer`, `roles/viewer`).
3. Creates Workload Identity Pool `github-actions-pool` and OIDC Provider `github-provider` (`https://token.actions.githubusercontent.com`) scoped strictly to `assertion.repository == 'SaveSoulApp/Breathaway-Backend'`.
4. Binds `roles/iam.workloadIdentityUser` and prints the exact `WIF_PROVIDER` and `WIF_SERVICE_ACCOUNT` values to store in GitHub Repository/Environment Secrets.

### Usage

Ensure you are authenticated via `gcloud auth login`, then pass the target GCP Project ID (defaults to `breathaway-development`):

```bash
bash scripts/setup/setup-wif.sh breathaway-development
bash scripts/setup/setup-wif.sh breathaway
```
