# Scripts Directory

Operational, deployment, setup, load-testing, maintenance, and utility scripts for the BreathAway NestJS backend.

## Directory Overview

| Directory / File                          | Purpose                                                                                          |
| :---------------------------------------- | :----------------------------------------------------------------------------------------------- |
| [`deploy/`](./deploy/README.md)           | Single-artifact, dual-service Cloud Run deployment orchestrator and environment configs          |
| [`setup/`](./setup/README.md)             | One-time GCP bootstrap scripts (Secret Manager inventory & Workload Identity Federation)         |
| [`load-test/`](./load-test/README.md)     | Grafana k6 benchmark account provisioning (`setup.ts`) and atomic cascade cleanup (`cleanup.ts`) |
| [`maintenance/`](./maintenance/README.md) | Cloud Run revision and Artifact Registry image pruning (`cleanup-cloud-run.py`)                  |
| [`utils/`](./utils/README.md)             | Standalone developer utilities (Supabase ES256 JWK export for key rotation)                      |
| [`deploy.sh`](./deploy.sh)                | Backward-compatible forwarding shim delegating all arguments to `scripts/deploy/deploy.sh`       |
