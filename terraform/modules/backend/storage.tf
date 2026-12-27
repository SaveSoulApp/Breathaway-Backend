# storage.tf
#
# Dedicated Cloud Storage Buckets for:
# 1. DSAR Data Portability Exports (GDPR Art. 15/20 & CCPA § 1798.110) — 7-day purge
# 2. Immutable Legal Document Archive (TERMS_OF_SERVICE, PRIVACY_POLICY, CANCELLATION_POLICY)
#
# Configured with:
# - Uniform bucket-level access (no public access)
# - Standard storage class in primary region

resource "google_storage_bucket" "dsar_exports" {
  name                        = "${var.project_id}-dsar-exports"
  location                    = var.region
  project                     = var.project_id
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # GDPR compliance & storage hygiene: automatically purge archives older than 7 days
  lifecycle_rule {
    condition {
      age = 7 # days
    }
    action {
      type = "Delete"
    }
  }
}

resource "google_storage_bucket" "legal_archive" {
  name                        = "${var.project_id}-legal-archive"
  location                    = var.region
  project                     = var.project_id
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # Bucket retention policy and object versioning are mutually exclusive in GCS.
  # Use WORM retention when legal_archive_retention_seconds > 0; otherwise fall back to versioning.
  dynamic "retention_policy" {
    for_each = var.legal_archive_retention_seconds > 0 ? [1] : []
    content {
      is_locked        = var.legal_archive_lock_retention
      retention_period = var.legal_archive_retention_seconds
    }
  }

  dynamic "versioning" {
    for_each = var.legal_archive_retention_seconds == 0 ? [1] : []
    content {
      enabled = true
    }
  }
}
