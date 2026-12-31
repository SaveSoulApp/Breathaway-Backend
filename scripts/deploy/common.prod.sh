#!/bin/bash

# ==============================================================================
# Environment Configuration: Production
# ==============================================================================

export PROJECT_ID="breathaway"
export NODE_ENV='production'

# GCS Buckets (Globally unique per environment)
export GCP_BUCKET_NAME='breathaway-documents'
export DSAR_EXPORT_BUCKET_NAME='breathaway-dsar-exports'

# Allowed Origins & Auth Issuers
export CORS_ORIGINS='["https://breathaway.app","https://www.breathaway.app"]'
export JWT_ISSUER='https://breathaway.app'
export APP_URL='https://breathaway.app/app'
export API_URL='https://backend-service-iluznymhka-el.a.run.app'

# Google Cloud OIDC Audience (Internal Services)
export GCP_OIDC_AUDIENCE='https://backend-service-iluznymhka-el.a.run.app,https://maintenance-service-iluznymhka-el.a.run.app'

# Google Cloud Admin OIDC Audience (Web OAuth 2.0 Client ID for internal admin portal Google Sign-In)
export GCP_ADMIN_OIDC_AUDIENCE='650653106486-bupe38ekf4sd4ecge1nskeln1ip6qtu5.apps.googleusercontent.com'

# Swagger UI Access Control (Disabled for prod)
export SWAGGER_ENABLED='false'

# Distributed Redis Rate Limiting
export IS_THROTTLING_ENABLED_VIA_REDIS='true'

# Cloud Run periodic /health liveness probe (set to 'true' to re-enable)
export ENABLE_LIVENESS_PROBE='false'

# Cloud Run Scaling Limits (Public Backend Service)
export BACKEND_MAX_INSTANCES='20'
export MAX_INSTANCES="${BACKEND_MAX_INSTANCES}"

# Supabase Realtime JWT Key ID for production
export SUPABASE_JWT_KEY_ID='0a9a5b55-b526-4e3e-9cc8-791966874e3b'

# Supported client platforms (Production is web-only for https://breathaway.app)
export REQUIRED_PLATFORMS='["web"]'

# WhatsApp Like Notification Configuration
export WHATSAPP_LIKE_NOTIFICATION_ENABLED='true'
export WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS='7'
export WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES='["+91"]'

# Instagram Business Account ID (for Graph API messaging via graph.facebook.com)
export INSTAGRAM_ACCOUNT_ID="17841444873658434"

# Source shared base configurations and derived variables
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
source "${SCRIPT_DIR}/common.base.sh"
