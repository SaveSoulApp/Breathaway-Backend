# load-balancer.tf
#
# Optional External HTTPS Application Load Balancer + Cloud Armor WAF in front of Cloud Run.
# Enable by setting enable_load_balancer = true and api_domain = "<your-api-domain>"
# in the environment tfvars, then switch BACKEND_INGRESS="internal-and-cloud-load-balancing"
# and TRUST_PROXY_HOPS="2" in deployment configuration.
#
# IMPORTANT: Before restricting BACKEND_INGRESS to "internal-and-cloud-load-balancing",
# update Pub/Sub push endpoints (pubsub.tf) and Cloud Scheduler HTTP targets (scheduler.tf)
# to route through your Load Balancer domain (api_domain) or internal VPC routing, as
# direct .a.run.app URLs reject external GCP push traffic under restricted ingress.
# Also tune/exclude Cloud Armor WAF rules for signed webhook paths (/api/v1/webhooks/*,
# /api/v1/subscriptions/webhooks/*) if JSON/ciphertext payloads trigger false positives.

resource "google_compute_security_policy" "backend_waf" {
  count       = var.enable_load_balancer ? 1 : 0
  project     = var.project_id
  name        = "${var.service_name}-waf-policy"
  description = "Cloud Armor WAF and rate-limiting policy for ${var.service_name}"

  # Default allow rule (required lowest priority)
  rule {
    action   = "allow"
    priority = 2147483647
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    description = "Default allow rule"
  }

  # Global IP rate-limiting / DDoS throttle
  rule {
    action   = "throttle"
    priority = 1000
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 300
        interval_sec = 60
      }
    }
    description = "Edge IP rate limit (300 req/min)"
  }

  # OWASP Top 10 preconfigured WAF rules
  rule {
    action   = "deny(403)"
    priority = 2000
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('sqli-v33-stable')"
      }
    }
    description = "Block SQL injection attempts"
  }

  rule {
    action   = "deny(403)"
    priority = 2010
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('xss-v33-stable')"
      }
    }
    description = "Block XSS attempts"
  }

  rule {
    action   = "deny(403)"
    priority = 2020
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('rce-v33-stable')"
      }
    }
    description = "Block remote code execution attempts"
  }

  rule {
    action   = "deny(403)"
    priority = 2030
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('lfi-v33-stable')"
      }
    }
    description = "Block local file inclusion / path traversal"
  }

  rule {
    action   = "deny(403)"
    priority = 2040
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('protocolattack-v33-stable')"
      }
    }
    description = "Block HTTP protocol / header smuggling attacks"
  }
}

resource "google_compute_region_network_endpoint_group" "backend_neg" {
  count                 = var.enable_load_balancer ? 1 : 0
  project               = var.project_id
  name                  = "${var.service_name}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = var.service_name
  }
}

resource "google_compute_backend_service" "backend_lb_service" {
  count           = var.enable_load_balancer ? 1 : 0
  project         = var.project_id
  name            = "${var.service_name}-lb-backend"
  protocol        = "HTTP"
  security_policy = google_compute_security_policy.backend_waf[0].id

  backend {
    group = google_compute_region_network_endpoint_group.backend_neg[0].id
  }
}

resource "google_compute_url_map" "backend_url_map" {
  count           = var.enable_load_balancer ? 1 : 0
  project         = var.project_id
  name            = "${var.service_name}-url-map"
  default_service = google_compute_backend_service.backend_lb_service[0].id
}

resource "google_compute_managed_ssl_certificate" "backend_ssl_cert" {
  count   = var.enable_load_balancer ? 1 : 0
  project = var.project_id
  name    = "${var.service_name}-managed-cert"

  managed {
    domains = [var.api_domain]
  }

  lifecycle {
    precondition {
      condition     = length(trimspace(var.api_domain)) > 0
      error_message = "api_domain must be non-empty when enable_load_balancer is true."
    }
  }
}

resource "google_compute_target_https_proxy" "backend_https_proxy" {
  count            = var.enable_load_balancer ? 1 : 0
  project          = var.project_id
  name             = "${var.service_name}-https-proxy"
  url_map          = google_compute_url_map.backend_url_map[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.backend_ssl_cert[0].id]
}

resource "google_compute_global_address" "backend_lb_ip" {
  count   = var.enable_load_balancer ? 1 : 0
  project = var.project_id
  name    = "${var.service_name}-lb-ip"
}

resource "google_compute_global_forwarding_rule" "backend_https_forwarding_rule" {
  count                 = var.enable_load_balancer ? 1 : 0
  project               = var.project_id
  name                  = "${var.service_name}-https-rule"
  target                = google_compute_target_https_proxy.backend_https_proxy[0].id
  ip_address            = google_compute_global_address.backend_lb_ip[0].id
  port_range            = "443"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}
