#!/bin/bash
set -euo pipefail

# ==============================================================================
# Workload Identity Federation Setup for GitHub Actions
# ==============================================================================
# Run this script locally to set up passwordless authentication for GitHub Actions.
# Make sure you are logged in to gcloud before running: `gcloud auth login`
# ==============================================================================

PROJECT_ID="${1:-${PROJECT_ID:-breathaway-development}}"
GITHUB_REPO="SaveSoulApp/Breathaway-Backend"

SERVICE_ACCOUNT_NAME="github-actions-cloud-run"
POOL_NAME="github-actions-pool"
PROVIDER_NAME="github-provider"

echo "Setting up Workload Identity Federation for $GITHUB_REPO on project $PROJECT_ID..."
gcloud config set project "$PROJECT_ID"

# 1. Enable Required APIs
echo "Enabling Required APIs (IAM Credentials, Resource Manager, Cloud Run, Cloud Build, Artifact Registry)..."
gcloud services enable \
  iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  --project="$PROJECT_ID"

# 2. Create the Service Account (Skip if it already exists)
echo "Creating Service Account ($SERVICE_ACCOUNT_NAME)..."
gcloud iam service-accounts create "$SERVICE_ACCOUNT_NAME" \
    --display-name="GitHub Actions Cloud Run Manager" \
    --project="$PROJECT_ID" || echo "Service account may already exist, continuing..."

SA_EMAIL="$SERVICE_ACCOUNT_NAME@$PROJECT_ID.iam.gserviceaccount.com"

# Grant minimal CI/CD deployment roles (project-level storage.admin and viewer omitted)
ROLES=(
  "roles/run.admin"
  "roles/artifactregistry.writer"
  "roles/cloudbuild.builds.editor"
  "roles/secretmanager.viewer"
  "roles/logging.viewer"
  "roles/serviceusage.serviceUsageConsumer"
)

echo "Granting least-privilege deployment IAM roles to $SA_EMAIL..."
for role in "${ROLES[@]}"; do
  echo " - Assigning $role..."
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:$SA_EMAIL" \
    --role="$role" \
    --condition=None \
    --quiet >/dev/null
done

# Grant serviceAccountUser strictly on Cloud Run runtime service accounts (not all SAs in project)
for runtime_sa in "backend-service@${PROJECT_ID}.iam.gserviceaccount.com" "maintenance-runner@${PROJECT_ID}.iam.gserviceaccount.com"; do
  echo " - Binding roles/iam.serviceAccountUser on ${runtime_sa}..."
  gcloud iam service-accounts add-iam-policy-binding "$runtime_sa" \
    --project="$PROJECT_ID" \
    --member="serviceAccount:$SA_EMAIL" \
    --role="roles/iam.serviceAccountUser" \
    --quiet >/dev/null || echo "Runtime SA ${runtime_sa} not yet created; bind roles/iam.serviceAccountUser after Terraform apply."
done

# Scope Cloud Build bucket access strictly to the Cloud Build staging bucket
CLOUDBUILD_BUCKET="gs://${PROJECT_ID}_cloudbuild"
echo " - Binding roles/storage.objectAdmin on ${CLOUDBUILD_BUCKET}..."
gcloud storage buckets add-iam-policy-binding "$CLOUDBUILD_BUCKET" \
  --member="serviceAccount:$SA_EMAIL" \
  --role="roles/storage.objectAdmin" \
  --quiet >/dev/null || echo "Cloud Build bucket ${CLOUDBUILD_BUCKET} does not exist yet; run once Cloud Build initializes."

# 3. Create the Workload Identity Pool
echo "Creating Workload Identity Pool ($POOL_NAME)..."
gcloud iam workload-identity-pools create "$POOL_NAME" \
    --location="global" \
    --display-name="GitHub Actions Pool" \
    --project="$PROJECT_ID" || echo "Pool may already exist, continuing..."

POOL_ID=$(gcloud iam workload-identity-pools describe "$POOL_NAME" \
  --location="global" --project="$PROJECT_ID" --format="value(name)")

# 4. Create the Workload Identity Provider (restricted to repo + protected deployment refs)
echo "Creating Workload Identity Provider ($PROVIDER_NAME)..."
gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_NAME" \
    --location="global" \
    --workload-identity-pool="$POOL_NAME" \
    --project="$PROJECT_ID" \
    --display-name="GitHub Provider" \
    --attribute-mapping="google.subject=assertion.sub,attribute.actor=assertion.actor,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository == '$GITHUB_REPO' && (assertion.ref == 'refs/heads/main' || assertion.ref == 'refs/heads/develop' || assertion.ref.startsWith('refs/tags/'))" \
    --issuer-uri="https://token.actions.githubusercontent.com" || echo "Provider may already exist, continuing..."

PROVIDER_ID=$(gcloud iam workload-identity-pools providers describe "$PROVIDER_NAME" \
  --location="global" --workload-identity-pool="$POOL_NAME" --project="$PROJECT_ID" --format="value(name)")

# 5. Bind the Service Account to the specific GitHub Repository
echo "Binding Service Account to GitHub Repository ($GITHUB_REPO)..."
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
    --project="$PROJECT_ID" \
    --role="roles/iam.workloadIdentityUser" \
    --member="principalSet://iam.googleapis.com/$POOL_ID/attribute.repository/$GITHUB_REPO" \
    --quiet >/dev/null

echo "======================================================================"
echo "✅ SETUP COMPLETE! Add the following as Secrets in your GitHub Repo:"
echo "======================================================================"
echo "Secret Name: WIF_PROVIDER"
echo "Secret Value: $PROVIDER_ID"
echo ""
echo "Secret Name: WIF_SERVICE_ACCOUNT"
echo "Secret Value: $SA_EMAIL"
echo "======================================================================"
