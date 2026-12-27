#!/usr/bin/env python3
"""Prune stale Cloud Run revisions and unreferenced Artifact Registry images.

Phase 1 iterates over each configured Cloud Run service, identifies the active
revisions receiving live traffic from Service-level `status.traffic` and
`spec.traffic`, and deletes non-serving revisions older than `--days-to-keep`
while retaining at least `--min-revisions` newest revisions per service.

Phase 2 collects the union of container image digests referenced by all
surviving revisions across every configured service, then deletes older
unreferenced Artifact Registry image versions past `--days-to-keep`.
"""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import subprocess
import sys
from typing import Any, Dict, List, Optional, Set, Tuple


DEFAULT_REGION = "asia-south1"
DEFAULT_REPOSITORY = "breathaway-backend"
DEFAULT_IMAGE_NAME = "backend-service"
DEFAULT_SERVICES = "backend-service,maintenance-service"
DEFAULT_DAYS_TO_KEEP = 7
DEFAULT_MIN_REVISIONS_TO_KEEP = 5


def run_command(cmd: List[str]) -> Tuple[int, str, str]:
    """Execute a subprocess command and return (returncode, stdout, stderr)."""
    result = subprocess.run(cmd, capture_output=True, text=True, check=False)
    return result.returncode, result.stdout, result.stderr


def extract_image_digest(image_uri: str) -> Optional[str]:
    """Extract the `sha256:...` digest from a container image reference."""
    if "@sha256:" in image_uri:
        return "sha256:" + image_uri.split("@sha256:")[1].split(":")[0]
    return None


def parse_timestamp(timestamp_str: Optional[str]) -> Optional[datetime]:
    """Parse an ISO-8601 UTC timestamp returned by gcloud JSON output."""
    if not timestamp_str:
        return None
    normalized = timestamp_str.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def parse_services_arg(raw_services: str) -> List[str]:
    """Parse a comma-separated list of Cloud Run service names."""
    services = [item.strip() for item in raw_services.split(",") if item.strip()]
    if not services:
        raise ValueError("At least one Cloud Run service must be specified.")
    return services


def get_traffic_serving_revisions(
    project_id: str, region: str, service_name: str
) -> Set[str]:
    """Fetch revision names receiving live or configured traffic on a service."""
    cmd = [
        "gcloud",
        "run",
        "services",
        "describe",
        service_name,
        f"--project={project_id}",
        f"--region={region}",
        "--format=json",
        "--quiet",
    ]
    code, out, err = run_command(cmd)
    if code != 0:
        raise RuntimeError(
            f"Failed to describe Cloud Run service '{service_name}': {err.strip()}"
        )

    service_data: Dict[str, Any] = json.loads(out or "{}")
    serving: Set[str] = set()

    for traffic_list in (
        service_data.get("status", {}).get("traffic", []),
        service_data.get("spec", {}).get("traffic", []),
    ):
        if not isinstance(traffic_list, list):
            continue
        for entry in traffic_list:
            if not isinstance(entry, dict):
                continue
            rev_name = entry.get("revisionName")
            if isinstance(rev_name, str) and rev_name:
                serving.add(rev_name)

    return serving


def collect_revision_images(revision: Dict[str, Any]) -> Set[str]:
    """Extract all `@sha256:...` digests referenced by a revision's containers."""
    digests: Set[str] = set()
    containers = revision.get("spec", {}).get("containers", [])
    if not isinstance(containers, list):
        return digests

    for container in containers:
        if not isinstance(container, dict):
            continue
        image_uri = container.get("image", "")
        if isinstance(image_uri, str) and image_uri:
            digest = extract_image_digest(image_uri)
            if digest:
                digests.add(digest)
    return digests


def cleanup_revisions_for_service(
    project_id: str,
    region: str,
    service_name: str,
    cutoff_date: datetime,
    min_revisions_to_keep: int,
    dry_run: bool,
) -> Tuple[Set[str], int, int]:
    """Prune old non-serving revisions for one service and return surviving digests."""
    print(f"\n--- Checking Cloud Run service: {service_name} ({region}) ---")

    serving_revisions = get_traffic_serving_revisions(project_id, region, service_name)
    print(
        f"Traffic-serving revisions for {service_name}: "
        f"{sorted(serving_revisions) if serving_revisions else '[]'}"
    )

    cmd = [
        "gcloud",
        "run",
        "revisions",
        "list",
        f"--project={project_id}",
        f"--service={service_name}",
        f"--region={region}",
        "--sort-by=~metadata.creationTimestamp",
        "--format=json",
        "--quiet",
    ]
    code, out, err = run_command(cmd)
    if code != 0:
        raise RuntimeError(
            f"Error listing revisions for '{service_name}': {err.strip()}"
        )

    revisions: List[Dict[str, Any]] = json.loads(out or "[]")
    print(f"Found {len(revisions)} total revisions for {service_name}.")

    surviving_digests: Set[str] = set()
    deleted_count = 0
    failed_count = 0

    for idx, rev in enumerate(revisions):
        metadata = rev.get("metadata", {})
        rev_name = metadata.get("name", "<unknown>")
        created_at = parse_timestamp(metadata.get("creationTimestamp"))
        rev_digests = collect_revision_images(rev)

        is_protected_by_index = idx < min_revisions_to_keep
        is_serving_traffic = rev_name in serving_revisions

        if is_protected_by_index or is_serving_traffic:
            reason = "traffic" if is_serving_traffic else f"top-{min_revisions_to_keep}"
            print(f"[KEEP] Revision {rev_name} ({reason})")
            surviving_digests.update(rev_digests)
            continue

        if created_at is None or created_at >= cutoff_date:
            print(f"[KEEP] Revision {rev_name} (within retention window)")
            surviving_digests.update(rev_digests)
            continue

        age_days = (datetime.now(timezone.utc) - created_at).days
        if dry_run:
            print(
                f"[DRY-RUN DELETE] Revision {rev_name} "
                f"(age: {age_days}d, no active traffic)"
            )
            deleted_count += 1
            continue

        print(f"[DELETE] Revision {rev_name} (age: {age_days}d, no active traffic)...")
        del_cmd = [
            "gcloud",
            "run",
            "revisions",
            "delete",
            rev_name,
            f"--project={project_id}",
            f"--region={region}",
            "--quiet",
        ]
        d_code, _, d_err = run_command(del_cmd)
        if d_code == 0:
            deleted_count += 1
        else:
            failed_count += 1
            print(f"Failed to delete revision {rev_name}: {d_err.strip()}", file=sys.stderr)
            surviving_digests.update(rev_digests)

    return surviving_digests, deleted_count, failed_count


def cleanup_artifact_registry(
    project_id: str,
    region: str,
    repository: str,
    image_name: str,
    surviving_digests: Set[str],
    cutoff_date: datetime,
    dry_run: bool,
) -> Tuple[int, int]:
    """Delete unreferenced Artifact Registry image digests older than cutoff_date."""
    image_path = f"{region}-docker.pkg.dev/{project_id}/{repository}/{image_name}"
    print(f"\n=== Phase 2: Checking Artifact Registry ({image_path}) ===")
    print(f"Protected image digests across surviving revisions: {len(surviving_digests)}")

    cmd = [
        "gcloud",
        "artifacts",
        "docker",
        "images",
        "list",
        image_path,
        f"--project={project_id}",
        "--include-tags",
        "--format=json",
        "--quiet",
    ]
    code, out, err = run_command(cmd)
    if code != 0:
        raise RuntimeError(f"Error listing Artifact Registry images: {err.strip()}")

    images: List[Dict[str, Any]] = json.loads(out or "[]")
    print(f"Found {len(images)} container image versions.")

    deleted_count = 0
    failed_count = 0

    for img in images:
        version = img.get("version")
        if not isinstance(version, str) or not version.startswith("sha256:"):
            continue

        if version in surviving_digests:
            print(f"[KEEP] Image {version[:19]} (used by surviving revision)")
            continue

        timestamp = parse_timestamp(img.get("updateTime") or img.get("createTime"))
        if timestamp is None or timestamp >= cutoff_date:
            print(f"[KEEP] Image {version[:19]} (within retention window)")
            continue

        age_days = (datetime.now(timezone.utc) - timestamp).days
        target = f"{image_path}@{version}"

        if dry_run:
            print(
                f"[DRY-RUN DELETE] Image {version[:19]} "
                f"(age: {age_days}d, unused, tags: {img.get('tags', [])})"
            )
            deleted_count += 1
            continue

        print(f"[DELETE] Image {version[:19]} (age: {age_days}d, unused)...")
        del_cmd = [
            "gcloud",
            "artifacts",
            "docker",
            "images",
            "delete",
            target,
            f"--project={project_id}",
            "--delete-tags",
            "--quiet",
        ]
        d_code, _, d_err = run_command(del_cmd)
        if d_code == 0:
            deleted_count += 1
        else:
            failed_count += 1
            print(f"Failed to delete image {version[:19]}: {d_err.strip()}", file=sys.stderr)

    return deleted_count, failed_count


def parse_bool_env(env_name: str, default: bool = False) -> bool:
    """Parse boolean environment flags consistently."""
    raw = os.getenv(env_name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def parse_args() -> argparse.Namespace:
    """Parse CLI arguments with environment variable defaults."""
    parser = argparse.ArgumentParser(
        description="Clean up old non-serving Cloud Run revisions and unused Artifact Registry images."
    )
    parser.add_argument(
        "--project",
        default=os.getenv("GCP_PROJECT_ID", ""),
        help="GCP project ID (defaults to GCP_PROJECT_ID env var).",
    )
    parser.add_argument(
        "--region",
        default=os.getenv("GCP_REGION", DEFAULT_REGION),
        help=f"Cloud Run and Artifact Registry region (default: {DEFAULT_REGION}).",
    )
    parser.add_argument(
        "--repository",
        default=os.getenv("ARTIFACT_REPOSITORY", DEFAULT_REPOSITORY),
        help=f"Artifact Registry repository name (default: {DEFAULT_REPOSITORY}).",
    )
    parser.add_argument(
        "--image-name",
        default=os.getenv("ARTIFACT_IMAGE_NAME", DEFAULT_IMAGE_NAME),
        help=f"Artifact Registry Docker image name (default: {DEFAULT_IMAGE_NAME}).",
    )
    parser.add_argument(
        "--services",
        default=os.getenv("CLOUD_RUN_SERVICES", DEFAULT_SERVICES),
        help=f"Comma-separated Cloud Run services (default: {DEFAULT_SERVICES}).",
    )
    parser.add_argument(
        "--days-to-keep",
        type=int,
        default=int(os.getenv("DAYS_TO_KEEP", str(DEFAULT_DAYS_TO_KEEP))),
        help=f"Retention age in days (default: {DEFAULT_DAYS_TO_KEEP}).",
    )
    parser.add_argument(
        "--min-revisions",
        type=int,
        default=int(os.getenv("MIN_REVISIONS_TO_KEEP", str(DEFAULT_MIN_REVISIONS_TO_KEEP))),
        help=f"Minimum newest revisions to retain per service (default: {DEFAULT_MIN_REVISIONS_TO_KEEP}).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=parse_bool_env("DRY_RUN", False),
        help="Log planned deletions without deleting resources.",
    )
    return parser.parse_args()


def main() -> int:
    """Entry point orchestrating revision and image cleanup."""
    args = parse_args()

    if not args.project:
        print(
            "Error: --project or GCP_PROJECT_ID environment variable must be provided.",
            file=sys.stderr,
        )
        return 1

    if args.days_to_keep < 0 or args.min_revisions < 1:
        print(
            "Error: --days-to-keep must be >= 0 and --min-revisions must be >= 1.",
            file=sys.stderr,
        )
        return 1

    services = parse_services_arg(args.services)
    cutoff_date = datetime.now(timezone.utc) - timedelta(days=args.days_to_keep)
    mode_label = "DRY-RUN" if args.dry_run else "EXECUTE"

    print(
        f"Starting Cloud Run & Artifact Registry cleanup [{mode_label}] "
        f"project={args.project} region={args.region} "
        f"services={services} cutoff={cutoff_date.isoformat()}"
    )

    all_surviving_digests: Set[str] = set()
    total_revs_deleted = 0
    total_revs_failed = 0

    print("\n=== Phase 1: Checking Cloud Run Revisions ===")
    for service_name in services:
        digests, deleted, failed = cleanup_revisions_for_service(
            project_id=args.project,
            region=args.region,
            service_name=service_name,
            cutoff_date=cutoff_date,
            min_revisions_to_keep=args.min_revisions,
            dry_run=args.dry_run,
        )
        all_surviving_digests.update(digests)
        total_revs_deleted += deleted
        total_revs_failed += failed

    imgs_deleted, imgs_failed = cleanup_artifact_registry(
        project_id=args.project,
        region=args.region,
        repository=args.repository,
        image_name=args.image_name,
        surviving_digests=all_surviving_digests,
        cutoff_date=cutoff_date,
        dry_run=args.dry_run,
    )

    print(
        f"\nCleanup summary [{mode_label}]: "
        f"revisions_deleted={total_revs_deleted}, revisions_failed={total_revs_failed}, "
        f"images_deleted={imgs_deleted}, images_failed={imgs_failed}"
    )

    if total_revs_failed > 0 or imgs_failed > 0:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
