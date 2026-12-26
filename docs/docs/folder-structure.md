---
sidebar_position: 4
---

# Folder Structure

This page describes the organization of the BreathAway repository. The project uses a clear separation between the core framework setup, external integrations, shared components, and feature modules.

---

## 📁 Repository Overview

Here is a high-level overview of the repository directories:

```
├── .agents/               # Custom AI agent guidelines, workflows, and skills
├── .github/               # GitHub Actions CI/CD workflows and configurations
├── prisma/                # Prisma ORM folder (schema definition and database migrations)
├── scripts/               # Utility shell scripts (e.g. deployment, testing envs setup)
├── terraform/             # Multi-environment Terraform IaC (modules/backend + environments/{dev,prod})
│   ├── modules/backend/   # Shared GCP module (IAM, Secret Manager, Cloud Scheduler, Pub/Sub, GCS, BigQuery)
│   └── environments/      # Isolated state roots for dev and prod
├── test/                  # E2E and Grafana k6 load testing suites (test/load/)
├── docs/                  # Docusaurus documentation website
├── src/                   # Main NestJS source code directory
├── package.json           # Project configurations and npm script shortcuts
├── tsconfig.json          # Global TypeScript configuration
└── pnpm-workspace.yaml    # Workspaces definition for pnpm
```

> For a full catalog of internal and open-source skills stored under `.agents/skills/`, see [AI Agent Skills](./ai-skills.md).

---

## 📁 The `src/` Directory Structure

The internal application code is organized as follows:

```
src/
├── common/                # Shared framework components
│   ├── decorators/        # Custom parameter or route decorators
│   ├── dto/               # Common data transfer objects
│   ├── enums/             # Global TypeScript enumerations
│   ├── filters/           # Framework-level exception filters
│   ├── guards/            # Global/common guards (e.g. client identity)
│   ├── interceptors/      # Common response/request interceptors
│   ├── middlewares/       # Express/NestJS middleware classes
│   ├── pipes/             # Input transformations and validators
│   └── utils/             # Helper utilities
│
├── config/                # Global configuration definitions and Swagger setups
│
├── core/                  # Core modules and GCP cloud integrations
│   ├── base/              # Abstract classes and base components
│   ├── crypto/            # Local AES/HMAC utilities & binary ByteA helpers (CryptoUtils)
│   ├── exception-filters/ # Top-level global exception handler
│   ├── gcp-secret-manager/# GCP Secret Manager integration
│   ├── identity-crypto/   # Envelope field encryption orchestrator (PII & compact enc:v1:)
│   ├── kms/               # Cloud KMS and Secret Manager key-wrapping adapters
│   └── logger/            # Pino structured logging provider
│
├── infrastructure/        # Third-party adapters and connections
│   ├── bigquery/          # BigQuery DSAR audit log export service (BigQueryAuditService)
│   ├── database/          # Prisma database client setup, pool telemetry, and filters
│   ├── http/              # Resilient HTTP client module & service (Axios wrapper with CLS tracing)
│   ├── ip-geolocation/    # IPinfo Lite country lookup service
│   ├── redis/             # Centralized Redis pool, Lua eval(), and ThrottlerStorageRedisService
│   └── storage/           # Google Cloud Storage service & V4 signed URL generator (GcpStorageService)
│
├── modules/               # Feature-based domain modules (business logic)
│   ├── auth/              # JWT, login, session management
│   ├── legal/             # Versioned legal policies & GDPR Article 7 consent tracking
│   ├── matches/           # Matching lifecycle and acknowledgment tracking
│   ├── profiles/          # User personal profiles
│   ├── transactions/      # Gateway-agnostic canonical purchase ledger
│   └── .../               # Other business modules (30 total)
│
├── shared/                # Shared business domains and domain exception classes
│   └── domain/
│       └── exceptions/    # Common domain error definitions
│
├── types/                 # Express, request, or environment type definitions
├── app.controller.ts      # Root entry controller
├── app.module.ts          # Main application module containing registration
├── app.service.ts         # Root entry service
└── main.ts                # Bootstrap file (entry point of the application)
```

---

## 📂 Structure of a Feature Module

Each folder inside `src/modules/` is self-contained. It encapsulates all classes, validation schemas, and types required for that specific feature.

Here is the standard layout of a feature module:

```
src/modules/likes/
├── dto/                   # Data Transfer Objects
│   ├── request/           # Incoming validations (e.g., create-like.request.dto.ts)
│   ├── response/          # Outgoing mappings (e.g., like.response.dto.ts)
│   └── index.ts           # Barrel file for exports
├── entities/              # Local business domain models (if applicable)
├── likes.controller.ts    # HTTP endpoint controller
├── likes.module.ts        # NestJS module definitions
├── likes.service.ts       # Business logic implementation
├── likes.types.ts         # Internal module types
└── tests/                 # Unit tests (e.g., likes.service.spec.ts)
```

---

## 📁 The `scripts/` Directory Structure

Utility scripts and operational automations are organized into domain-specific subdirectories:

```
scripts/
├── deploy/                     # Cloud Run deployment orchestrator and environment configurations
│   ├── deploy.sh               # Main build and deployment script
│   ├── common.base.sh          # Shared configurations and defaults across environments
│   ├── common.dev.sh           # Development environment overrides
│   ├── common.prod.sh          # Production environment overrides
│   └── common.secrets.sh       # Secret Manager container bindings (Layer 3)
├── maintenance/                # Routine maintenance and operational cleanup
│   └── cleanup-cloud-run.py    # Prunes stale Cloud Run revisions and unreferenced images
├── setup/                      # One-time developer or infrastructure bootstrap scripts
│   ├── setup-secrets.sh        # Idempotent Secret Manager creation & label tagging (--env=dev|prod)
│   └── setup-wif.sh            # Sets up GCP Workload Identity Federation for GitHub Actions
├── utils/                      # Helper utilities and operational tools
│   ├── export-supabase-public-key.ts # Exports Supabase private JWK for standby key import
│   └── publish-legal-doc.mjs         # Hashes, uploads (GCS), and publishes versioned legal snapshots
└── deploy.sh                   # Backward-compatible forwarding shim to deploy/deploy.sh
```
