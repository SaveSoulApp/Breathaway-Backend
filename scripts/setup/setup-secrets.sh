#!/bin/bash
set -euo pipefail

# ==============================================================================
# Idempotent GCP Secret Manager Setup & Labeling Script
# ==============================================================================
# Creates all canonical application secrets (if missing) and applies standard
# metadata labels (section, env, rotation) for the target environment.
#
# Usage:
#   bash scripts/setup/setup-secrets.sh --env=prod
#   bash scripts/setup/setup-secrets.sh --env=dev
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

ENV="dev"
DRY_RUN="false"

print_status() { echo -e "\033[0;34m🔐 $1\033[0m"; }
print_success() { echo -e "\033[0;32m✅ $1\033[0m"; }
print_warning() { echo -e "\033[0;33m⚠️  $1\033[0m"; }
print_error() { echo -e "\033[0;31m❌ $1\033[0m"; exit 1; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --env=*)
            ENV="${1#*=}"
            shift
            ;;
        --env|-e)
            [[ -z "${2:-}" ]] && print_error "Missing value for $1 flag"
            ENV="$2"
            shift 2
            ;;
        --dry-run)
            DRY_RUN="true"
            shift
            ;;
        --help|-h)
            echo "Usage: $0 [--env=<dev|prod>] [--dry-run]"
            exit 0
            ;;
        *)
            print_error "Unknown argument '$1'. Run '$0 --help' for usage."
            ;;
    esac
done

if [[ "${ENV}" != "dev" && "${ENV}" != "prod" ]]; then
    print_error "Invalid environment '${ENV}'. Allowed values are 'dev' or 'prod'."
fi

source "${PROJECT_ROOT}/scripts/deploy/common.${ENV}.sh"
source "${PROJECT_ROOT}/scripts/deploy/common.secrets.sh"

: "${PROJECT_ID:?Variable PROJECT_ID is not set}"

if [[ "${ENV}" == "prod" ]]; then
    ENV_LABEL="prod"
    PAYMENTS_ENV_LABEL="prod"
else
    ENV_LABEL="dev"
    PAYMENTS_ENV_LABEL="sandbox"
fi

# Format: "<secret_id>|<section>|<env_label>|<rotation>"
SECRETS_SPEC=(
    # --- Integrations ---
    "${SECRET_INSTAGRAM_ACCESS_TOKEN}|integrations|${ENV_LABEL}|manual"
    "${SECRET_IPINFO_TOKEN}|integrations|${ENV_LABEL}|manual"
    "${SECRET_META_APP_SECRET}|integrations|${ENV_LABEL}|manual"
    "${SECRET_META_VERIFY_TOKEN}|integrations|${ENV_LABEL}|manual"

    # --- Authentication & Client Security ---
    "${SECRET_API_KEYS}|auth|${ENV_LABEL}|manual"
    "${SECRET_CLIENT_IDS}|auth|${ENV_LABEL}|manual"
    "${SECRET_JWT_SECRET}|auth|${ENV_LABEL}|manual"
    "${SECRET_FIREBASE_CLIENT_EMAIL}|auth|${ENV_LABEL}|manual"
    "${SECRET_FIREBASE_PRIVATE_KEY}|auth|${ENV_LABEL}|manual"

    # --- Database & Storage ---
    "${SECRET_DATABASE_URL}|database|${ENV_LABEL}|manual"
    "${SECRET_REDIS_URL}|database|${ENV_LABEL}|manual"

    # --- Cryptography & KMS ---
    "${SECRET_ACTIVE_MASTER_KEY_ID}|crypto|${ENV_LABEL}|manual"
    "${SECRET_GCP_SECRET_MASTER_KEYS}|crypto|${ENV_LABEL}|manual"
    "${SECRET_HMAC_KEY_BASE64}|crypto|${ENV_LABEL}|manual"
    "${SECRET_KMS_ACTIVE_KEY_ID}|crypto|${ENV_LABEL}|manual"
    "${SECRET_KMS_KEY_NAMES}|crypto|${ENV_LABEL}|manual"

    # --- Chat & Supabase ---
    "${SECRET_ACTIVE_CHAT_MASTER_KEY_ID}|chats|${ENV_LABEL}|manual"
    "${SECRET_GCP_SECRET_CHAT_MASTER_KEYS}|chats|${ENV_LABEL}|manual"
    "${SECRET_SUPABASE_JWT_PRIVATE_KEY}|chats|${ENV_LABEL}|manual"
    "${SECRET_SUPABASE_SERVICE_ROLE_KEY}|chats|${ENV_LABEL}|manual"
    "${SECRET_SUPABASE_URL}|chats|${ENV_LABEL}|manual"

    # --- Payments & Subscriptions ---
    "${SECRET_CASHFREE_APP_ID}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_CASHFREE_SECRET_KEY}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_RAZORPAY_KEY_ID}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_RAZORPAY_KEY_SECRET}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_RAZORPAY_WEBHOOK_SECRET}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_REVENUECAT_WEBHOOK_SECRET}|payments|${ENV_LABEL}|manual"
    "${SECRET_STRIPE_PUBLISHABLE_KEY}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_STRIPE_SECRET_KEY}|payments|${PAYMENTS_ENV_LABEL}|manual"
    "${SECRET_STRIPE_WEBHOOK_SECRET}|payments|${PAYMENTS_ENV_LABEL}|manual"

    # --- Notifications ---
    "${SECRET_BREVO_API_KEY}|notifications|${ENV_LABEL}|manual"
    "${SECRET_LITEAPP_WHATSAPP_KEY}|notifications|${ENV_LABEL}|manual"
    "${SECRET_RESEND_API_KEY}|notifications|${ENV_LABEL}|manual"

    # --- API Documentation ---
    "${SECRET_SWAGGER_USERNAME}|docs|${ENV_LABEL}|manual"
    "${SECRET_SWAGGER_PASSWORD}|docs|${ENV_LABEL}|manual"
)

if [[ "${#SECRETS_SPEC[@]}" -ne "${#COMMON_SECRETS[@]}" ]]; then
    print_error "Secret inventory drift detected: SECRETS_SPEC (${#SECRETS_SPEC[@]}) != COMMON_SECRETS (${#COMMON_SECRETS[@]}) in scripts/deploy/common.secrets.sh"
fi

print_status "Configuring ${#SECRETS_SPEC[@]} secrets for project [${PROJECT_ID}] (env=${ENV_LABEL}, payments=${PAYMENTS_ENV_LABEL})"

if [[ "${DRY_RUN}" == "false" ]]; then
    gcloud services enable secretmanager.googleapis.com --project="${PROJECT_ID}" --quiet
fi

created_count=0
updated_count=0

for entry in "${SECRETS_SPEC[@]}"; do
    IFS='|' read -r secret_id section env_label rotation <<< "${entry}"
    labels="section=${section},env=${env_label},rotation=${rotation}"

    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "[DRY-RUN] ${secret_id} -> labels: ${labels}"
        continue
    fi

    if gcloud secrets describe "${secret_id}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
        gcloud secrets update "${secret_id}" \
            --project="${PROJECT_ID}" \
            --update-labels="${labels}" \
            --quiet >/dev/null
        updated_count=$((updated_count + 1))
        echo "  ↻ Updated labels: ${secret_id} (${labels})"
    else
        gcloud secrets create "${secret_id}" \
            --project="${PROJECT_ID}" \
            --replication-policy="automatic" \
            --labels="${labels}" \
            --quiet >/dev/null
        created_count=$((created_count + 1))
        echo "  + Created secret: ${secret_id} (${labels})"
    fi
done

if [[ "${DRY_RUN}" == "false" ]]; then
    print_success "Done! Created: ${created_count}, Updated: ${updated_count} in project [${PROJECT_ID}]."
    print_warning "Remember to add secret versions (values) before deploying Cloud Run:"
    echo "  printf '%s' '<VALUE>' | gcloud secrets versions add <secret-id> --data-file=- --project=${PROJECT_ID}"
fi
