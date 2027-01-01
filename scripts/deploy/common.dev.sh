#!/bin/bash

# ==============================================================================
# Environment Configuration: Development
# ==============================================================================

export PROJECT_ID="breathaway-development"
export NODE_ENV='development'

# GCS Buckets (Globally unique per environment)
export GCP_BUCKET_NAME='breathaway-development-documents'
export DSAR_EXPORT_BUCKET_NAME='breathaway-development-dsar-exports'

# Allowed Origins & Auth Issuers
export CORS_ORIGINS='["http://localhost:3000","http://localhost:5173","https://dev.breathaway.app"]'
export JWT_ISSUER='https://dev.breathaway.app'
export APP_URL='https://dev.breathaway.app/app'
export API_URL='https://backend-service-54c574542a-el.a.run.app'

# Google Cloud OIDC Audience (Internal Services)
export GCP_OIDC_AUDIENCE='https://backend-service-54c574542a-el.a.run.app,https://maintenance-service-54c574542a-el.a.run.app'

# Google Cloud Admin OIDC Audience (Web OAuth 2.0 Client ID for internal admin portal Google Sign-In)
export GCP_ADMIN_OIDC_AUDIENCE='707990195739-kmfi2dl8843sh4rvgstr22frjsehql9s.apps.googleusercontent.com'

# Swagger UI Access Control (Enabled for dev)
export SWAGGER_ENABLED='true'

# Distributed Redis Rate Limiting
export IS_THROTTLING_ENABLED_VIA_REDIS='true'

# Cloud Run periodic /health liveness probe (set to 'true' to re-enable)
export ENABLE_LIVENESS_PROBE='false'

# Cloud Run Scaling Limits (Public Backend Service)
export BACKEND_MAX_INSTANCES='10'
export MAX_INSTANCES="${BACKEND_MAX_INSTANCES}"

# Supabase Realtime JWT Key ID for development
export SUPABASE_JWT_KEY_ID='07a5a024-3d60-4f91-a3e3-39645975dac1'

# Supported client platforms (Development includes Postman for testing)
export REQUIRED_PLATFORMS='["ios","android","web","postman"]'

# WhatsApp Like Notification Configuration
export WHATSAPP_LIKE_NOTIFICATION_ENABLED='true'
export WHATSAPP_LIKE_NOTIFICATION_BUFFER_DAYS='7'
export WHATSAPP_LIKE_ALLOWED_COUNTRY_CODES='["+91"]'

# Instagram Business Account ID (for Graph API messaging via graph.facebook.com)
export INSTAGRAM_ACCOUNT_ID="17841444873658434"

# Source shared base configurations and derived variables
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
source "${SCRIPT_DIR}/common.base.sh"
