# Terraform Infrastructure (GCP)

Manages Google Cloud Platform infrastructure for the BreathAway backend across isolated **Development** and **Production** environments using Terraform `>= 1.5.0` and the `hashicorp/google` provider (`~> 7.33.0`).

> **Scope note:** Cloud Run revisions are deployed via [scripts/deploy/deploy.sh](../scripts/deploy/deploy.sh). Terraform reads deployed `backend-service` and `maintenance-service` metadata via data blocks to wire IAM, Pub/Sub push endpoints, and Cloud Scheduler OIDC targets.

---

## Directory Layout

```text
terraform/
├── environments/
│   ├── dev/                 # GCS state: gs://breathaway-development-terraform-state (prefix: dev)
│   └── prod/                # GCS state: gs://breathaway-prod-terraform-state (prefix: prod)
└── modules/
    └── backend/             # Shared GCP infrastructure module
        ├── artifact-registry.tf   # Docker repo + automated image cleanup rules
        ├── audit-logs.tf          # Pub/Sub -> BigQuery audit streaming & Cloud Logging linked dataset
        ├── backend-iam.tf         # `backend-service` SA & least-privilege IAM bindings
        ├── outputs.tf             # Module outputs (SA emails, bucket/dataset/repo IDs)
        ├── pubsub.tf              # OIDC-authenticated Pub/Sub topics & push subscriptions
        ├── scheduler.tf           # `scheduler-invoker` + `maintenance-runner` SAs & Cloud Scheduler jobs
        ├── secrets.tf             # Canonical `local.secret_names` Secret Manager inventory
        ├── storage.tf             # DSAR exports GCS bucket (private, 7-day delete lifecycle)
        └── variables.tf           # Module input variables (`project_id`, `region`, service names)
```

---

## Provisioned Resources

| Component                       | File                                                           | Key Details                                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------ | :------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Artifact Registry**           | [artifact-registry.tf](./modules/backend/artifact-registry.tf) | Docker repo `breathaway-backend`; `cleanup_policy_dry_run = false`; deletes images older than 10 days while keeping the 5 most recent and `prod*`/`v*` tags                                                                                                                                                                                                                                    |
| **Backend Identity & IAM**      | [backend-iam.tf](./modules/backend/backend-iam.tf)             | `backend-service` SA granted per-secret `secretAccessor`, `cloudsql.client`, `pubsub.publisher`, `cloudkms.cryptoKeyEncrypterDecrypter`, `browser`, DSAR bucket `storage.objectAdmin`, self `serviceAccountTokenCreator` (V4 signed URLs), `bigquery.dataViewer`, and `bigquery.jobUser`                                                                                                       |
| **Secrets Sync Inventory**      | [secrets.tf](./modules/backend/secrets.tf)                     | `local.secret_names` drives `backend_common_secrets` IAM bindings; must stay synchronized with [GcpSecretName](../src/common/enums/gcp-secret-name.enum.ts) and [common.secrets.sh](../scripts/deploy/common.secrets.sh)                                                                                                                                                                       |
| **Pub/Sub Push Delivery**       | [pubsub.tf](./modules/backend/pubsub.tf)                       | `pubsub-invoker` SA (`roles/run.invoker`) delivering OIDC-authenticated POSTs to `/api/v1/pubsub/ingest` for `credit-expiry`, `identity-workflows`, `notifications-stream`, `meta-webhooks` (60s ack), and `dsar-export` (300s ack)                                                                                                                                                            |
| **Cloud Scheduler & Worker SA** | [scheduler.tf](./modules/backend/scheduler.tf)                 | `scheduler-invoker` SA triggers `maintenance-service` (`maintenance-runner` SA) on cron schedules (`expire-credit-bundles-job` `0 0 * * *`, `reconcile-payments-job` `*/30 * * * *`, `purge-expired-user-sessions-job` `0 3 * * 0`, `process-whatsapp-deliveries-job` `0 * * * *`); deprecated `rotate-instagram-token-job` is disabled by default (`enable_instagram_token_rotation = false`) |
| **Audit & App Logs**            | [audit-logs.tf](./modules/backend/audit-logs.tf)               | `audit-logs-topic` → BigQuery `audit_logs_dataset.events` (`deletion_protection = true`); Cloud Logging bucket `breathaway-app-logs` (90-day retention, Analytics enabled) + `breathaway-app-log-sink` + BigQuery linked dataset `app_logs_bq_link`                                                                                                                                            |
| **Monitoring & Uptime Checks**  | [monitoring.tf](./modules/backend/monitoring.tf)               | Cloud Monitoring API, email alerts, 5xx/latency/saturation/scheduler alert policies (`enable_monitoring = true`), and an optional 60s HTTPS `/health` uptime check + failure alert toggled separately via `enable_health_uptime_check` (currently `false` in `dev` and `prod` `terraform.tfvars`)                                                                                                  |
| **DSAR Exports Storage**        | [storage.tf](./modules/backend/storage.tf)                     | `${var.project_id}-dsar-exports` GCS bucket with uniform bucket-level access, enforced public access prevention, and 7-day auto-delete lifecycle rule                                                                                                                                                                                                                                          |

---

## Common Commands

Always run Terraform from the target environment directory (`environments/dev` or `environments/prod`), after authenticating via `gcloud auth application-default login` (or Workload Identity / service account credentials):

```bash
# Development
cd terraform/environments/dev
terraform init
terraform plan
terraform apply

# Production
cd terraform/environments/prod
terraform init
terraform plan
terraform apply
```

> **Note:** Secret **values** are not stored or managed in Terraform. Create Secret Manager secret resources/versions in GCP Console or via `gcloud secrets`, then register the canonical secret ID across `secrets.tf`, `GcpSecretName`, and `scripts/deploy/common.secrets.sh` before applying.
>
> **Fresh GCP Project Bootstrap:** On a brand-new GCP project where the Google-managed Pub/Sub service agent (`service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com`) has not been provisioned yet, run `gcloud beta services identity create --service=pubsub.googleapis.com --project=<PROJECT_ID> --quiet` before full `terraform apply` so `pubsub_token_creator` and `pubsub_bq_writer` IAM bindings succeed.
