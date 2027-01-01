# variables.tf
# Module input variables for Breathaway Backend GCP Infrastructure

variable "project_id" {
  description = "The GCP project ID where infrastructure is deployed"
  type        = string
}

variable "region" {
  description = "The default GCP region for regional resources"
  type        = string
  default     = "asia-south1"
}

variable "service_name" {
  description = "The Cloud Run service name of the public backend"
  type        = string
  default     = "backend-service"
}

variable "maintenance_service_name" {
  description = "The Cloud Run service name of the maintenance worker service"
  type        = string
  default     = "maintenance-service"
}

variable "instagram_secret_name" {
  description = "Secret Manager secret identifier for the Instagram access token"
  type        = string
  default     = "access-token-instagram"
}

variable "enable_instagram_token_rotation" {
  description = "Whether to provision the monthly Cloud Scheduler job for Instagram token rotation (deprecated)"
  type        = bool
  default     = false
}

variable "enable_load_balancer" {
  description = "Whether to provision the External HTTPS Application Load Balancer + Cloud Armor WAF in front of Cloud Run"
  type        = bool
  default     = false
}

variable "api_domain" {
  description = "Public API hostname for the managed SSL certificate on the External HTTPS Load Balancer (e.g. api.breathaway.app)"
  type        = string
  default     = ""
}

variable "enable_monitoring" {
  description = "Whether to enable Cloud Monitoring API, uptime checks, and alerting policies"
  type        = bool
  default     = true
}

variable "enable_health_uptime_check" {
  description = "Whether to enable the periodic Cloud Monitoring HTTPS uptime check probing GET /health and its failure alert policy (requires enable_monitoring = true)"
  type        = bool
  default     = false
}

variable "alert_notification_emails" {
  description = "Email addresses notified when Cloud Monitoring alert policies fire"
  type        = list(string)
  default     = ["admin@breathaway.app"]
}

variable "cloud_run_max_instances" {
  description = "Configured max_instances ceiling for backend-service used to calculate saturation alert thresholds"
  type        = number
  default     = 20
}

variable "legal_archive_retention_seconds" {
  description = "Retention period in seconds for immutable legal document snapshots (default 7 years; set to 0 to disable bucket retention policy)"
  type        = number
  default     = 220752000
}

variable "legal_archive_lock_retention" {
  description = "Whether to permanently lock the legal archive bucket retention policy (irreversible once applied)"
  type        = bool
  default     = false
}
