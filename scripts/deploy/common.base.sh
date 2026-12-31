#!/bin/bash

# ==============================================================================
# Base Environment Configuration: Shared Defaults & Invariants
#
# Serves as the single source of truth for non-sensitive application defaults,
# hardware specifications, and invariant constants shared across development
# and production environments.
#
# Environment-specific scripts (common.dev.sh, common.prod.sh) define their
# specific variables (e.g. PROJECT_ID, NODE_ENV, CORS_ORIGINS) and source
# this file to inherit all shared configurations without code duplication.
# ==============================================================================

# Regional & Infrastructure Invariants
export REGION="${REGION:-asia-south1}"
export REPOSITORY="${REPOSITORY:-breathaway-backend}"
export SERVICE_NAME="${SERVICE_NAME:-backend-service}"
export MAINTENANCE_SERVICE_NAME="${MAINTENANCE_SERVICE_NAME:-maintenance-service}"

# Derived Service Accounts and Artifact Registry URLs (requires PROJECT_ID)
if [[ -n "${PROJECT_ID:-}" ]]; then
    export BACKEND_SERVICE_ACCOUNT="backend-service@${PROJECT_ID}.iam.gserviceaccount.com"
    export MAINTENANCE_SERVICE_ACCOUNT="maintenance-runner@${PROJECT_ID}.iam.gserviceaccount.com"
    export GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS="${GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS:-pubsub-invoker@${PROJECT_ID}.iam.gserviceaccount.com,scheduler-invoker@${PROJECT_ID}.iam.gserviceaccount.com}"
    export IMAGE_BASE_URL="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPOSITORY}/${SERVICE_NAME}"
    export GCP_PROJECT_ID="${PROJECT_ID}"
fi

# Application & Logging Defaults
export APP_NAME="${APP_NAME:-BreathAway}"
export APP_URL="${APP_URL:-https://breathaway.app/app}"
export API_URL="${API_URL:-https://backend-service-iluznymhka-el.a.run.app}"
export DEPLOYMENT_ENV="${DEPLOYMENT_ENV:-gcp}"
export TRUST_PROXY_HOPS="${TRUST_PROXY_HOPS:-1}"
export LOG_LEVEL="${LOG_LEVEL:-info}"
export SHOULD_LOG_RESPONSE="${SHOULD_LOG_RESPONSE:-false}"
export IS_THROTTLING_ENABLED_VIA_REDIS="${IS_THROTTLING_ENABLED_VIA_REDIS:-true}"
export REQUIRED_PLATFORMS="${REQUIRED_PLATFORMS:-[\"web\"]}"
export MIN_APP_VERSION="${MIN_APP_VERSION:-1.0.0}"

# Firebase Admin SDK Configuration
export FIREBASE_PROJECT_ID="${FIREBASE_PROJECT_ID:-${PROJECT_ID:-breathaway-development}}"

# JWT & Authentication Defaults
export JWT_EXPIRES_IN="${JWT_EXPIRES_IN:-60m}"
export JWT_REFRESH_EXPIRES_IN="${JWT_REFRESH_EXPIRES_IN:-14d}"
export JWT_AUDIENCE="${JWT_AUDIENCE:-breathaway-mobile-app}"
export OTP_TTL="${OTP_TTL:-900}"
export OTP_RATE_LIMIT_TTL="${OTP_RATE_LIMIT_TTL:-120}"

# Mail Provider Configuration
export EMAIL_FROM_ADDRESS="${EMAIL_FROM_ADDRESS:-no-reply@breathaway.app}"
export EMAIL_FROM_NAME="${EMAIL_FROM_NAME:-Breathaway}"
export EMAIL_LOGO_URL="${EMAIL_LOGO_URL:-https://jxnkxtuewseugvgmikes.supabase.co/storage/v1/object/public/public-assets/logo/breathaway-wordmark.png}"
export EMAIL_PROVIDERS="${EMAIL_PROVIDERS:-resend,brevo,mailgun}"
export MAILGUN_API_KEY="${MAILGUN_API_KEY:-}"
export MAILGUN_DOMAIN="${MAILGUN_DOMAIN:-}"
export SENDGRID_API_KEY="${SENDGRID_API_KEY:-}"

# WhatsApp Provider Configuration
export WHATSAPP_PROVIDER="${WHATSAPP_PROVIDER:-liteapp}"
export LITEAPP_WHATSAPP_URL="${LITEAPP_WHATSAPP_URL:-https://www.liteapp.store}"
export WHATSAPP_LIKE_NOTIFICATION_ENABLED="${WHATSAPP_LIKE_NOTIFICATION_ENABLED:-false}"
export WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS="${WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS:-7}"
export WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES="${WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES:-[\"+91\"]}"
export WHATSAPP_RETRY_ENABLED="${WHATSAPP_RETRY_ENABLED:-true}"
export WHATSAPP_RETRY_DELAYS_HOURS="${WHATSAPP_RETRY_DELAYS_HOURS:-1,2,4,8,12}"
export WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES="${WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES:-5}"
export WHATSAPP_STATUS_MAX_AGE_HOURS="${WHATSAPP_STATUS_MAX_AGE_HOURS:-24}"
export WHATSAPP_RETRY_BATCH_SIZE="${WHATSAPP_RETRY_BATCH_SIZE:-50}"
export WHATSAPP_RETRY_CONCURRENCY="${WHATSAPP_RETRY_CONCURRENCY:-3}"

# Cloud Pub/Sub & Business Policy Limits
export AUDIT_PUBSUB_TOPIC="${AUDIT_PUBSUB_TOPIC:-audit-logs-topic}"
export CREDIT_EXPIRY_DAYS="${CREDIT_EXPIRY_DAYS:-90}"
export LIKE_EXPIRY_DAYS="${LIKE_EXPIRY_DAYS:-90}"

# Cloud Run Resources (Public Backend Service)
export ENABLE_LIVENESS_PROBE="${ENABLE_LIVENESS_PROBE:-false}"
export BACKEND_CPU="${BACKEND_CPU:-${CPU:-2}}"
export BACKEND_MEMORY="${BACKEND_MEMORY:-${MEMORY:-2Gi}}"
export BACKEND_MIN_INSTANCES="${BACKEND_MIN_INSTANCES:-${MIN_INSTANCES:-0}}"
export BACKEND_MAX_INSTANCES="${BACKEND_MAX_INSTANCES:-${MAX_INSTANCES:-20}}"
export BACKEND_CONCURRENCY="${BACKEND_CONCURRENCY:-${CONCURRENCY:-40}}"

# Backwards Compatibility Aliases
export CPU="${BACKEND_CPU}"
export MEMORY="${BACKEND_MEMORY}"
export MIN_INSTANCES="${BACKEND_MIN_INSTANCES}"
export MAX_INSTANCES="${BACKEND_MAX_INSTANCES}"
export CONCURRENCY="${BACKEND_CONCURRENCY}"

# Cloud Run Resources (Internal Maintenance Service)
export MAINTENANCE_CPU="${MAINTENANCE_CPU:-2}"
export MAINTENANCE_MEMORY="${MAINTENANCE_MEMORY:-2Gi}"
export MAINTENANCE_MIN_INSTANCES="${MAINTENANCE_MIN_INSTANCES:-0}"
export MAINTENANCE_MAX_INSTANCES="${MAINTENANCE_MAX_INSTANCES:-3}"
export MAINTENANCE_CONCURRENCY="${MAINTENANCE_CONCURRENCY:-20}"

# Database Connection Pool Sizing & Timeouts
export DB_POOL_MAX="${DB_POOL_MAX:-8}"
export DB_POOL_MIN="${DB_POOL_MIN:-0}"
export DB_POOL_ACQUISITION_TIMEOUT_MS="${DB_POOL_ACQUISITION_TIMEOUT_MS:-5000}"
export DB_POOL_IDLE_TIMEOUT_MS="${DB_POOL_IDLE_TIMEOUT_MS:-10000}"
export DB_POOL_STATEMENT_TIMEOUT_MS="${DB_POOL_STATEMENT_TIMEOUT_MS:-15000}"

# Geographic & Enrichment Defaults
export DEFAULT_COUNTRY_CODE="${DEFAULT_COUNTRY_CODE:-US}"
export IPINFO_TIMEOUT_MS="${IPINFO_TIMEOUT_MS:-1500}"
