#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

# Ensure deployment always executes from project root
cd "${PROJECT_ROOT}"

# Default values
ENV="dev"
FORCE_BUILD="false"
DEPLOY_PUBLIC="true"
DEPLOY_MAINTENANCE="true"
PIN_SECRETS="true"

# Helper logging functions
print_status() { echo -e "\033[0;34m🔨 $1\033[0m"; }
print_success() { echo -e "\033[0;32m✅ $1\033[0m"; }
print_warning() { echo -e "\033[0;33m⚠️  $1\033[0m"; }
print_error() { echo -e "\033[0;31m❌ $1\033[0m"; exit 1; }

# Parse arguments
while [[ $# -gt 0 ]]; do
    case "$1" in
        --env=*)
            ENV="${1#*=}"
            shift
            ;;
        --env|-e)
            if [[ -z "${2:-}" ]]; then
                print_error "Missing value for $1 flag"
            fi
            ENV="$2"
            shift 2
            ;;
        --force)
            FORCE_BUILD="true"
            shift
            ;;
        --no-maintenance)
            DEPLOY_MAINTENANCE="false"
            shift
            ;;
        --only-maintenance)
            DEPLOY_PUBLIC="false"
            DEPLOY_MAINTENANCE="true"
            shift
            ;;
        --only-public)
            DEPLOY_PUBLIC="true"
            DEPLOY_MAINTENANCE="false"
            shift
            ;;
        --no-pin-secrets)
            PIN_SECRETS="false"
            shift
            ;;
        --help|-h)
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --env=<dev|prod>, -e <dev|prod>   Target deployment environment (default: dev)"
            echo "  --force                           Force Docker image rebuild even if tag exists"
            echo "  --no-maintenance                  Skip deploying the internal maintenance-service"
            echo "  --only-maintenance                Deploy only the internal maintenance-service"
            echo "  --only-public                     Deploy only the public backend-service"
            echo "  --no-pin-secrets                  Skip resolving and pinning concrete secret versions (fallback to :latest)"
            echo "  --help, -h                        Show this help message"
            exit 0
            ;;
        *)
            print_error "Unknown argument '$1'. Run '$0 --help' for usage."
            ;;
    esac
done

# Validate environment
if [[ "${ENV}" != "dev" && "${ENV}" != "prod" ]]; then
    print_error "Invalid environment '${ENV}'. Allowed values are 'dev' or 'prod'."
fi

# Locate and source environment configuration
BASE_CONFIG_FILE="${SCRIPT_DIR}/common.base.sh"
if [[ ! -f "${BASE_CONFIG_FILE}" ]]; then
    print_error "Base configuration not found at ${BASE_CONFIG_FILE}"
fi

ENV_CONFIG_FILE="${SCRIPT_DIR}/common.${ENV}.sh"
if [[ ! -f "${ENV_CONFIG_FILE}" ]]; then
    print_error "Environment configuration not found at ${ENV_CONFIG_FILE}"
fi

print_status "Loading environment configuration: [${ENV}] (${ENV_CONFIG_FILE})"
source "${ENV_CONFIG_FILE}"

# Validate required variables
: "${PROJECT_ID:?Variable PROJECT_ID is not set}"
: "${IMAGE_BASE_URL:?Variable IMAGE_BASE_URL is not set}"
: "${SERVICE_NAME:?Variable SERVICE_NAME is not set}"
: "${REGION:?Variable REGION is not set}"
: "${GCP_BUCKET_NAME:?Variable GCP_BUCKET_NAME is not set}"
: "${DSAR_EXPORT_BUCKET_NAME:?Variable DSAR_EXPORT_BUCKET_NAME is not set}"
: "${WHATSAPP_PROVIDER:?Variable WHATSAPP_PROVIDER is not set}"
: "${LITEAPP_WHATSAPP_URL:?Variable LITEAPP_WHATSAPP_URL is not set}"
: "${APP_URL:?Variable APP_URL is not set}"
: "${API_URL:?Variable API_URL is not set}"

if [[ ! "${LITEAPP_WHATSAPP_URL}" =~ ^https?:// ]]; then
    print_error "LITEAPP_WHATSAPP_URL must be a valid HTTP/HTTPS URL: ${LITEAPP_WHATSAPP_URL}"
fi

if [[ ! "${APP_URL}" =~ ^https?:// ]]; then
    print_error "APP_URL must be a valid HTTP/HTTPS URL: ${APP_URL}"
fi

if [[ ! "${API_URL}" =~ ^https?:// ]]; then
    print_error "API_URL must be a valid HTTP/HTTPS URL: ${API_URL}"
fi

if [[ -z "${GCP_ADMIN_OIDC_AUDIENCE:-}" || "${GCP_ADMIN_OIDC_AUDIENCE:-}" == *"REPLACE_WITH_"* ]]; then
    if [[ "${ENV}" == "prod" ]]; then
        print_error "GCP_ADMIN_OIDC_AUDIENCE must be configured with a valid Web OAuth Client ID in common.prod.sh before deploying to production."
    else
        print_warning "GCP_ADMIN_OIDC_AUDIENCE is unset or contains a placeholder value in common.${ENV}.sh; browser admin OAuth tokens will be rejected until configured."
    fi
fi

# Bind image tag to Git Commit Hash
GIT_COMMIT=$(git rev-parse --short HEAD)
IMAGE_TAG_WITH_COMMIT="${IMAGE_BASE_URL}:${GIT_COMMIT}"

# Shared runtime secrets across services
SECRETS_CONFIG_FILE="${SCRIPT_DIR}/common.secrets.sh"
if [[ ! -f "${SECRETS_CONFIG_FILE}" ]]; then
    print_error "Secrets configuration not found at ${SECRETS_CONFIG_FILE}"
fi

source "${SECRETS_CONFIG_FILE}"

# Array holding resolved secrets with environment-specific pinned versions (INFRA-03)
RESOLVED_SECRETS=()

# Helper function to dynamically resolve active secret versions per environment (INFRA-03)
resolve_secret_versions() {
    if [[ "${PIN_SECRETS}" != "true" ]]; then
        print_status "Secret version pinning disabled (--no-pin-secrets). Retaining unpinned :latest."
        RESOLVED_SECRETS=("${COMMON_SECRETS[@]}")
        return 0
    fi

    print_status "Resolving active secret versions for environment [${ENV}] (Project: ${PROJECT_ID})..."
    local tmp_dir
    tmp_dir="$(mktemp -d)"

    local pids=()

    for secret_entry in "${COMMON_SECRETS[@]}"; do
        local secret_target="${secret_entry#*=}"
        local secret_name="${secret_target%%:*}"
        local configured_version="${secret_target##*:}"

        # If already explicitly pinned to a concrete number, preserve it
        if [[ -n "${configured_version:-}" && "${configured_version}" != "latest" ]]; then
            echo "${configured_version}" > "${tmp_dir}/${secret_name}"
            continue
        fi

        (
            version=$( (gcloud secrets versions describe "latest" \
                --secret="${secret_name}" \
                --project="${PROJECT_ID}" \
                --format="value(name)" 2>/dev/null || true) | awk -F'/' '{print $NF}' )

            if [[ -n "${version:-}" ]]; then
                echo "${version}" > "${tmp_dir}/${secret_name}"
            else
                echo "latest" > "${tmp_dir}/${secret_name}"
            fi
        ) &
        pids+=($!)
    done

    # Wait for all parallel background fetches
    for pid in "${pids[@]}"; do
        wait "${pid}" 2>/dev/null || true
    done

    local resolved_count=0
    local fallback_count=0

    for secret_entry in "${COMMON_SECRETS[@]}"; do
        local env_var="${secret_entry%%=*}"
        local secret_target="${secret_entry#*=}"
        local secret_name="${secret_target%%:*}"

        local version="latest"
        if [[ -f "${tmp_dir}/${secret_name}" ]]; then
            version="$(cat "${tmp_dir}/${secret_name}")"
        fi

        if [[ "${version}" != "latest" ]]; then
            resolved_count=$((resolved_count + 1))
        else
            fallback_count=$((fallback_count + 1))
            print_warning "Failed to resolve concrete version for secret [${secret_name}]. Falling back to unpinned :latest."
        fi

        RESOLVED_SECRETS+=("${env_var}=${secret_name}:${version}")
    done

    rm -rf "${tmp_dir}"
    print_success "Secret versions resolved: ${resolved_count} pinned to concrete versions, ${fallback_count} unpinned (:latest)"
}

# Helper function to generate serialized environment variable string (^~^VAR1=VAL1~VAR2=VAL2)
build_env_vars_string() {
    local swagger_enabled="${1:-${SWAGGER_ENABLED}}"
    local target_service="${2:-${SERVICE_NAME}}"

    # Auto-resolve live Cloud Run URL strictly for the specific target service to prevent cross-service OIDC replay
    local target_service_url
    target_service_url=$(gcloud run services describe "${target_service}" --project="${PROJECT_ID}" --region="${REGION}" --format="value(status.url)" 2>/dev/null || true)
    local resolved_oidc_audience="${target_service_url:-${GCP_OIDC_AUDIENCE:-}}"

    local env_vars=(
        "NODE_ENV=${NODE_ENV}"
        "LOG_LEVEL=${LOG_LEVEL}"
        "SHOULD_LOG_RESPONSE=${SHOULD_LOG_RESPONSE}"
        "DEPLOYMENT_ENV=${DEPLOYMENT_ENV}"
        "APP_NAME=${APP_NAME}"
        "APP_URL=${APP_URL}"
        "API_URL=${API_URL}"
        "REQUIRED_PLATFORMS=${REQUIRED_PLATFORMS}"
        "MIN_APP_VERSION=${MIN_APP_VERSION}"
        "CORS_ORIGINS=${CORS_ORIGINS}"
        "GCP_PROJECT_ID=${GCP_PROJECT_ID}"
        "GCP_BUCKET_NAME=${GCP_BUCKET_NAME}"
        "DSAR_EXPORT_BUCKET_NAME=${DSAR_EXPORT_BUCKET_NAME}"
        "INSTAGRAM_ACCOUNT_ID=${INSTAGRAM_ACCOUNT_ID:-}"
        "FIREBASE_PROJECT_ID=${FIREBASE_PROJECT_ID}"
        "JWT_EXPIRES_IN=${JWT_EXPIRES_IN}"
        "JWT_AUDIENCE=${JWT_AUDIENCE}"
        "JWT_ISSUER=${JWT_ISSUER}"
        "OTP_TTL=${OTP_TTL}"
        "EMAIL_FROM_ADDRESS=${EMAIL_FROM_ADDRESS}"
        "EMAIL_FROM_NAME=${EMAIL_FROM_NAME}"
        "EMAIL_LOGO_URL=${EMAIL_LOGO_URL}"
        "EMAIL_PROVIDERS=${EMAIL_PROVIDERS}"
        "MAILGUN_API_KEY=${MAILGUN_API_KEY}"
        "MAILGUN_DOMAIN=${MAILGUN_DOMAIN}"
        "SENDGRID_API_KEY=${SENDGRID_API_KEY}"
        "WHATSAPP_PROVIDER=${WHATSAPP_PROVIDER}"
        "LITEAPP_WHATSAPP_URL=${LITEAPP_WHATSAPP_URL}"
        "WHATSAPP_LIKE_NOTIFICATION_ENABLED=${WHATSAPP_LIKE_NOTIFICATION_ENABLED}"
        "WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS=${WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS}"
        "WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES=${WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES}"
        "WHATSAPP_RETRY_ENABLED=${WHATSAPP_RETRY_ENABLED}"
        "WHATSAPP_RETRY_DELAYS_HOURS=${WHATSAPP_RETRY_DELAYS_HOURS}"
        "WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES=${WHATSAPP_TRANSIENT_SEND_RETRY_MINUTES}"
        "WHATSAPP_STATUS_MAX_AGE_HOURS=${WHATSAPP_STATUS_MAX_AGE_HOURS}"
        "WHATSAPP_RETRY_BATCH_SIZE=${WHATSAPP_RETRY_BATCH_SIZE}"
        "WHATSAPP_RETRY_CONCURRENCY=${WHATSAPP_RETRY_CONCURRENCY}"
        "SWAGGER_ENABLED=${swagger_enabled}"
        "TRUST_PROXY_HOPS=${TRUST_PROXY_HOPS:-1}"
        "GCP_OIDC_AUDIENCE=${resolved_oidc_audience}"
        "GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS=${GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS:-}"
        "AUDIT_PUBSUB_TOPIC=${AUDIT_PUBSUB_TOPIC}"
        "CREDIT_EXPIRY_DAYS=${CREDIT_EXPIRY_DAYS}"
        "LIKE_EXPIRY_DAYS=${LIKE_EXPIRY_DAYS}"
        "DB_POOL_MAX=${DB_POOL_MAX:-8}"
        "DB_POOL_MIN=${DB_POOL_MIN:-0}"
        "DB_POOL_ACQUISITION_TIMEOUT_MS=${DB_POOL_ACQUISITION_TIMEOUT_MS:-5000}"
        "DB_POOL_IDLE_TIMEOUT_MS=${DB_POOL_IDLE_TIMEOUT_MS:-10000}"
        "DB_POOL_STATEMENT_TIMEOUT_MS=${DB_POOL_STATEMENT_TIMEOUT_MS:-15000}"
        "DEFAULT_COUNTRY_CODE=${DEFAULT_COUNTRY_CODE}"
        "IPINFO_TIMEOUT_MS=${IPINFO_TIMEOUT_MS}"
        "SUPABASE_JWT_KEY_ID=${SUPABASE_JWT_KEY_ID:-}"
        "IS_THROTTLING_ENABLED_VIA_REDIS=${IS_THROTTLING_ENABLED_VIA_REDIS:-true}"
    )

    if [[ -n "${GCP_ADMIN_OIDC_AUDIENCE:-}" ]]; then
        env_vars+=("GCP_ADMIN_OIDC_AUDIENCE=${GCP_ADMIN_OIDC_AUDIENCE}")
    fi

    # Join environment variables with ~ delimiter to handle commas safely (e.g. REQUIRED_PLATFORMS)
    local env_vars_str="^~^"
    for ev in "${env_vars[@]}"; do
        env_vars_str="${env_vars_str}${ev}~"
    done
    echo "${env_vars_str%~}"
}

build_image() {
    print_status "Checking Artifact Registry for existing image: ${IMAGE_TAG_WITH_COMMIT}"
    
    if [[ "${FORCE_BUILD}" == "false" ]]; then
        if gcloud artifacts docker images describe "${IMAGE_TAG_WITH_COMMIT}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
            print_success "Image already exists! Skipping build phase."
            return 0
        fi
    else
        print_status "Force flag provided! Rebuilding image even if it exists."
    fi

    print_status "Building new Docker image..."
    
    local gcloud_build_args=(
        builds submit
        --tag "${IMAGE_TAG_WITH_COMMIT}"
        --project "${PROJECT_ID}"
        --machine-type=e2-highcpu-8
        --timeout=900s
    )

    gcloud "${gcloud_build_args[@]}" || print_error "Docker build failed"
    print_success "Build completed successfully"
}

# Generic Cloud Run deployment handler
deploy_cloud_run_service() {
    # 1. Identity & Routing
    local target_service="$1"
    local service_account="$2"
    local ingress="$3"
    local allow_unauthenticated="$4"

    # 2. Compute Resources
    local cpu="$5"
    local memory="$6"

    # 3. Scaling & Concurrency
    local min_instances="$7"
    local max_instances="$8"
    local concurrency="$9"

    # 4. Application Configuration
    local swagger_enabled="${10:-false}"
    local request_timeout="${11:-60s}"

    print_status "Deploying to Cloud Run: ${target_service} (${REGION}) [CPU: ${cpu}, Memory: ${memory}, Scaling: ${min_instances}-${max_instances} instances, Concurrency: ${concurrency}, Timeout: ${request_timeout}, CPU Boost: Enabled, Ingress: ${ingress}]"

    local gcloud_run_args=(
        run deploy "${target_service}"
        --project="${PROJECT_ID}"
        --image="${IMAGE_TAG_WITH_COMMIT}"
        --region="${REGION}"
        --cpu="${cpu}"
        --memory="${memory}"
        --min-instances="${min_instances}"
        --max-instances="${max_instances}"
        --concurrency="${concurrency}"
        --timeout="${request_timeout}"
        --startup-probe="httpGet.path=/ready,httpGet.port=8080,initialDelaySeconds=2,timeoutSeconds=2,periodSeconds=3,failureThreshold=10"
        --cpu-boost
        --service-account="${service_account}"
        --ingress="${ingress}"
        --quiet
    )

    if [[ "${ENABLE_LIVENESS_PROBE:-false}" == "true" ]]; then
        gcloud_run_args+=(--liveness-probe="httpGet.path=/health,httpGet.port=8080,initialDelaySeconds=15,timeoutSeconds=5,periodSeconds=30,failureThreshold=3")
    else
        gcloud_run_args+=(--liveness-probe="")
    fi

    if [[ "${allow_unauthenticated}" == "true" ]]; then
        gcloud_run_args+=(--allow-unauthenticated)
    else
        gcloud_run_args+=(--no-allow-unauthenticated)
    fi

    if [[ -n "${CLOUD_SQL_INSTANCE:-}" ]]; then
        gcloud_run_args+=(--add-cloudsql-instances="${CLOUD_SQL_INSTANCE}")
    fi

    if [[ -n "${VPC_NETWORK:-}" && -n "${VPC_SUBNET:-}" ]]; then
        gcloud_run_args+=(
            --network="${VPC_NETWORK}"
            --subnet="${VPC_SUBNET}"
            --vpc-egress="${VPC_EGRESS:-private-ranges-only}"
        )
    fi

    # Attach serialized environment variables
    local env_vars_str
    env_vars_str="$(build_env_vars_string "${swagger_enabled}" "${target_service}")"
    gcloud_run_args+=(--set-env-vars="${env_vars_str}")

    # Attach shared secrets (dynamically resolved/pinned per environment)
    for secret in "${RESOLVED_SECRETS[@]}"; do
        gcloud_run_args+=(--update-secrets="${secret}")
    done
    gcloud_run_args+=(--remove-secrets="PUBSUB_VERIFICATION_TOKEN,ADMIN_USERNAME,ADMIN_PASSWORD")

    gcloud "${gcloud_run_args[@]}" || print_error "Deployment failed for ${target_service}"
    print_success "Deployment completed successfully for ${target_service}"
}

deploy_public_service() {
    local backend_sa="${BACKEND_SERVICE_ACCOUNT:-backend-service@${PROJECT_ID}.iam.gserviceaccount.com}"
    deploy_cloud_run_service \
        "${SERVICE_NAME}" \
        "${backend_sa}" \
        "${BACKEND_INGRESS:-all}" \
        "true" \
        "${BACKEND_CPU:-${CPU:-2}}" \
        "${BACKEND_MEMORY:-${MEMORY:-2Gi}}" \
        "${BACKEND_MIN_INSTANCES:-${MIN_INSTANCES:-0}}" \
        "${BACKEND_MAX_INSTANCES:-${MAX_INSTANCES:-20}}" \
        "${BACKEND_CONCURRENCY:-${CONCURRENCY:-40}}" \
        "${SWAGGER_ENABLED:-true}" \
        "${BACKEND_TIMEOUT:-60s}"
}

deploy_maintenance_service() {
    local maint_service="${MAINTENANCE_SERVICE_NAME:-maintenance-service}"
    local maint_sa="${MAINTENANCE_SERVICE_ACCOUNT:-maintenance-runner@${PROJECT_ID}.iam.gserviceaccount.com}"
    deploy_cloud_run_service \
        "${maint_service}" \
        "${maint_sa}" \
        "all" \
        "false" \
        "${MAINTENANCE_CPU:-2}" \
        "${MAINTENANCE_MEMORY:-2Gi}" \
        "${MAINTENANCE_MIN_INSTANCES:-0}" \
        "${MAINTENANCE_MAX_INSTANCES:-3}" \
        "${MAINTENANCE_CONCURRENCY:-20}" \
        "false" \
        "${MAINTENANCE_TIMEOUT:-300s}"
}

main() {
    print_status "Starting deployment for ${SERVICE_NAME} in environment [${ENV}] (Commit: ${GIT_COMMIT})"
    build_image
    resolve_secret_versions
    if [[ "${DEPLOY_PUBLIC}" == "true" ]]; then
        deploy_public_service
    fi
    if [[ "${DEPLOY_MAINTENANCE}" == "true" ]]; then
        deploy_maintenance_service
    fi
}

main
