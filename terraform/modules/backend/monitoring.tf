# monitoring.tf
#
# Cloud Monitoring API enablement, notification channels, /health uptime check,
# log-based Scheduler metrics, and SRE alerting policies for Cloud Run.

locals {
  monitoring_uptime_host = (
    var.enable_load_balancer && var.api_domain != ""
    ? var.api_domain
    : trimsuffix(trimprefix(data.google_cloud_run_v2_service.backend_service.uri, "https://"), "/")
  )
  monitoring_channels = [
    for ch in google_monitoring_notification_channel.email_alerts : ch.name
  ]
}

# 1. Enable Cloud Monitoring API in the target GCP project
resource "google_project_service" "monitoring_api" {
  count   = var.enable_monitoring ? 1 : 0
  project = var.project_id
  service = "monitoring.googleapis.com"

  disable_on_destroy = false
}

# 2. Email Notification Channels
resource "google_monitoring_notification_channel" "email_alerts" {
  for_each = var.enable_monitoring ? toset(var.alert_notification_emails) : toset([])

  project      = var.project_id
  display_name = "BreathAway SRE Alerts (${each.value})"
  type         = "email"

  labels = {
    email_address = each.value
  }

  depends_on = [google_project_service.monitoring_api]
}

# 3. HTTPS Uptime Check probing GET /health
resource "google_monitoring_uptime_check_config" "backend_health" {
  count = var.enable_monitoring && var.enable_health_uptime_check ? 1 : 0

  project      = var.project_id
  display_name = "${var.service_name} Liveness (/health)"
  timeout      = "10s"
  period       = "60s"

  http_check {
    path         = "/health"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = local.monitoring_uptime_host
    }
  }

  depends_on = [google_project_service.monitoring_api]
}

# 4. Alert Policy: Uptime Check Failure
resource "google_monitoring_alert_policy" "uptime_health_failure" {
  count = var.enable_monitoring && var.enable_health_uptime_check ? 1 : 0

  project      = var.project_id
  display_name = "[${var.service_name}] Liveness Uptime Check Failed"
  combiner     = "OR"

  conditions {
    display_name = "Uptime check failed from multiple regions"
    condition_threshold {
      filter          = "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.labels.check_id=\"${google_monitoring_uptime_check_config.backend_health[0].uptime_check_id}\" AND resource.type=\"uptime_url\""
      comparison      = "COMPARISON_GT"
      threshold_value = 1
      duration        = "120s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_NEXT_OLDER"
        cross_series_reducer = "REDUCE_COUNT_FALSE"
        group_by_fields      = ["resource.label.*"]
      }

      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels
  alert_strategy {
    auto_close = "1800s"
  }

  depends_on = [google_project_service.monitoring_api]
}

# 5. Alert Policy: Cloud Run 5xx Spike (includes /ready 503 & unhandled 500s)
resource "google_monitoring_alert_policy" "cloud_run_5xx_spike" {
  count = var.enable_monitoring ? 1 : 0

  project      = var.project_id
  display_name = "[${var.service_name}] High 5xx Error Count"
  combiner     = "OR"

  conditions {
    display_name = "Cloud Run 5xx responses > 5 per minute over 5m"
    condition_threshold {
      filter          = "metric.type=\"run.googleapis.com/request_count\" AND resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${var.service_name}\" AND metric.labels.response_code_class=\"5xx\""
      comparison      = "COMPARISON_GT"
      threshold_value = 5
      duration        = "300s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels
  alert_strategy {
    auto_close = "1800s"
  }

  depends_on = [google_project_service.monitoring_api]
}

# 6. Alert Policy: High p95 Request Latency (> 2s)
resource "google_monitoring_alert_policy" "cloud_run_high_latency" {
  count = var.enable_monitoring ? 1 : 0

  project      = var.project_id
  display_name = "[${var.service_name}] High p95 Request Latency (>2s)"
  combiner     = "OR"

  conditions {
    display_name = "Cloud Run p95 latency > 2000ms for 5m"
    condition_threshold {
      filter          = "metric.type=\"run.googleapis.com/request_latencies\" AND resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${var.service_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 2000
      duration        = "300s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }

      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels
  alert_strategy {
    auto_close = "1800s"
  }

  depends_on = [google_project_service.monitoring_api]
}

# 7. Alert Policy: Cloud Run Instance Saturation (>= 85% max_instances)
resource "google_monitoring_alert_policy" "cloud_run_instance_saturation" {
  count = var.enable_monitoring ? 1 : 0

  project      = var.project_id
  display_name = "[${var.service_name}] Container Instance Saturation"
  combiner     = "OR"

  conditions {
    display_name = "Active container instances near max_instances ceiling"
    condition_threshold {
      filter          = "metric.type=\"run.googleapis.com/container/instance_count\" AND resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${var.service_name}\" AND metric.labels.state=\"active\""
      comparison      = "COMPARISON_GT"
      threshold_value = max(1, floor(0.85 * var.cloud_run_max_instances))
      duration        = "180s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels
  alert_strategy {
    auto_close = "1800s"
  }

  depends_on = [google_project_service.monitoring_api]
}

# 8. Log-Based Metric & Alert Policy: Cloud Scheduler Job Errors
resource "google_logging_metric" "scheduler_job_errors" {
  count = var.enable_monitoring ? 1 : 0

  project     = var.project_id
  name        = "${var.service_name}_scheduler_job_errors"
  description = "Counts Cloud Scheduler execution errors across internal maintenance jobs"
  filter      = "resource.type=\"cloud_scheduler_job\" AND severity>=ERROR"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
}

resource "google_monitoring_alert_policy" "scheduler_job_errors" {
  count = var.enable_monitoring ? 1 : 0

  project      = var.project_id
  display_name = "[${var.service_name}] Cloud Scheduler Job Errors"
  combiner     = "OR"

  conditions {
    display_name = "One or more Cloud Scheduler job executions failed"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.scheduler_job_errors[0].name}\" AND resource.type=\"cloud_scheduler_job\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "60s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  notification_channels = local.monitoring_channels
  alert_strategy {
    auto_close = "1800s"
  }

  depends_on = [google_project_service.monitoring_api]
}
