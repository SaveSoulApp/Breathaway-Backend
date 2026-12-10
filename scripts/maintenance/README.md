# Maintenance Scripts (`scripts/maintenance/`)

Operational scripts for cleaning up stale GCP Cloud Run revisions and unreferenced Docker images in Artifact Registry.

---

## Files

| File                                             | Purpose                                                                          |
| :----------------------------------------------- | :------------------------------------------------------------------------------- |
| [`cleanup-cloud-run.py`](./cleanup-cloud-run.py) | Two-phase pruning of old Cloud Run revisions and unused Artifact Registry images |

---

## `cleanup-cloud-run.py`

Prevents unbounded Artifact Registry storage growth and stale Cloud Run revision accumulation. Runs automatically on a schedule via [`.github/workflows/cleanup-cloud-run.yaml`](../../.github/workflows/cleanup-cloud-run.yaml) or manually by operators.

### Two-Phase Pruning Logic

```mermaid
flowchart TD
    START["cleanup-cloud-run.py"] --> P1["Phase 1: gcloud run revisions list<br/>(--sort-by=~creationTimestamp)"]
    P1 --> KEEP1["Keep:<br/>1. Latest MIN_REVISIONS_TO_KEEP (5) revisions<br/>2. Revisions newer than DAYS_TO_KEEP (10) days<br/>3. Any revision serving &gt;0% live traffic"]
    P1 --> DEL1["Delete remaining stale revisions<br/>&amp; record surviving image refs"]
    KEEP1 --> P2["Phase 2: gcloud artifacts docker images list"]
    DEL1 --> P2
    P2 --> KEEP2["Keep:<br/>1. Images referenced by any surviving revision (tag or digest)<br/>2. Images newer than DAYS_TO_KEEP (10) days"]
    P2 --> DEL2["Delete unreferenced old images<br/>(--delete-tags)"]
```

### Configuration Defaults

| Constant                | Default                  | Description                                     |
| :---------------------- | :----------------------- | :---------------------------------------------- |
| `PROJECT_ID`            | `breathaway-development` | Target GCP project                              |
| `REGION`                | `asia-south1`            | Cloud Run & Artifact Registry region            |
| `REPOSITORY`            | `breathaway-backend`     | Artifact Registry Docker repository             |
| `SERVICE_NAME`          | `backend-service`        | Cloud Run service whose revisions are inspected |
| `DAYS_TO_KEEP`          | `10`                     | Retention window in days before pruning         |
| `MIN_REVISIONS_TO_KEEP` | `5`                      | Minimum most-recent revisions always retained   |

### Usage

Requires an authenticated `gcloud` CLI session with Cloud Run Admin and Artifact Registry Admin/Writer permissions:

```bash
python3 scripts/maintenance/cleanup-cloud-run.py
```
