# terraform.tfvars
#
# Environment-specific configuration for Development.

project_id               = "breathaway-development"
region                   = "asia-south1"
service_name             = "backend-service"
maintenance_service_name = "maintenance-service"

# Set to true to re-enable periodic /health Cloud Monitoring uptime checks
enable_health_uptime_check = false
