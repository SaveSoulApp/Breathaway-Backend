---
sidebar_position: 5
sidebar_label: AI Agent Skills
---

# AI Agent Skills & Engineering Guardrails

The BreathAway backend uses modular **Agent Skills** stored in `.agents/skills/` (following the open [`agentskills.io`](https://agentskills.io) specification) alongside repository rules in `AGENTS.md`. These skills ensure AI coding assistants follow BreathAway's NestJS, Prisma, PostgreSQL, Redis, and GCP Cloud Run production standards automatically.

External open-source skills are pinned and integrity-hashed in `skills-lock.json` at the repository root, while internal BreathAway skills carry `metadata.author: Breathaway` in their `SKILL.md` frontmatter.

---

## Table of Contents {#table-of-contents}

- [At a Glance (Summary Matrix)](#at-a-glance)
- [BreathAway Internal Skills (`author: Breathaway`)](#breathaway-internal-skills)
  - [Architecture, API & Documentation](#architecture-api-documentation)
  - [Database, Security & Observability](#database-security-observability)
  - [Infrastructure, Testing & Delivery Workflows](#infrastructure-testing-delivery)
- [Open-Source Skills](#open-source-skills)
  - [Redis (`redis/agent-skills`)](#redis-agent-skills)
  - [PostgreSQL (`supabase/agent-skills`)](#supabase-agent-skills)
  - [Engineering Discipline (`obra/superpowers`)](#obra-superpowers)
  - [Security Auditing (`trailofbits/skills`)](#trailofbits-skills)
- [Managing & Auditing Skills](#managing-and-auditing-skills)

---

## At a Glance {#at-a-glance}

We currently maintain **24 skills** (13 internal BreathAway skills + 11 vetted open-source skills) and **1 workspace rule** (`pnpm_force.md`):

| Skill                                                        | Source / Author                        | Category        | Primary Use                                                       |
| :----------------------------------------------------------- | :------------------------------------- | :-------------- | :---------------------------------------------------------------- |
| [`nestjs-gcp-expert`](#nestjs-gcp-expert)                    | `Breathaway` (Internal)                | Architecture    | Core NestJS + Prisma + GCP backend rules & conventions            |
| [`api-design-expert`](#api-design-expert)                    | `Breathaway` (Internal)                | API & Contracts | REST standards, Swagger/OpenAPI decorators, DTO shapes            |
| [`error-handling-expert`](#error-handling-expert)            | `Breathaway` (Internal)                | Reliability     | Exception filters, Prisma error mapping, error sanitization       |
| [`notification-events-expert`](#notification-events-expert)  | `Breathaway` (Internal)                | Architecture    | Decoupled domain events (`EventEmitter2`) for notifications       |
| [`nestjs-comment-writer`](#nestjs-comment-writer)            | `Breathaway` (Internal)                | Documentation   | Production TSDoc/JSDoc comments (business why + mechanics)        |
| [`prisma-optimizer`](#prisma-optimizer)                      | `Breathaway` (Internal)                | Database        | N+1 prevention, query tuning, indexing, Cloud SQL pooling         |
| [`security-reviewer`](#security-reviewer)                    | `Breathaway` (Internal)                | Security        | Firebase/Identity Platform JWTs, RBAC, IDOR, OWASP checks         |
| [`observability-expert`](#observability-expert)              | `Breathaway` (Internal)                | Observability   | Pino structured logging, Cloud Trace/Logging, correlation IDs     |
| [`devops-gcp-expert`](#devops-gcp-expert)                    | `Breathaway` (Internal)                | Infrastructure  | Cloud Run, Terraform, Secret Manager, Cloud Scheduler, CI/CD      |
| [`test-automation-expert`](#test-automation-expert)          | `Breathaway` (Internal)                | Testing         | Jest unit tests, Supertest E2E specs, shared mock factories       |
| [`ai-review`](#ai-review)                                    | `Breathaway` (Internal)                | Code Review     | Local branch diff review against `develop` (bugs, security, perf) |
| [`resolve-review`](#resolve-review)                          | `Breathaway` (Internal)                | Code Review     | Structured resolution of `/ai-review` findings                    |
| [`prepare-for-pull-request`](#prepare-for-pull-request)      | `Breathaway` (Internal)                | CI / Delivery   | Local CI gate runner (Prisma, lint, Prettier, `tsc`, Jest)        |
| [`use-pnpm`](#use-pnpm)                                      | `Breathaway` (Rule)                    | Tooling         | Enforces `pnpm` instead of `npm` for all package operations       |
| [`redis-core`](#redis-agent-skills)                          | `redis/agent-skills` (`Redis, Inc.`)   | Caching & Data  | Redis data-structure selection and colon key naming               |
| [`redis-connections`](#redis-agent-skills)                   | `redis/agent-skills` (`Redis, Inc.`)   | Caching & Perf  | Connection pooling, pipelining, timeouts, avoiding `KEYS`         |
| [`redis-security`](#redis-agent-skills)                      | `redis/agent-skills` (`Redis, Inc.`)   | Security        | Production TLS (`rediss://`), ACL least privilege, hardening      |
| [`redis-observability`](#redis-agent-skills)                 | `redis/agent-skills` (`Redis, Inc.`)   | Observability   | `INFO` metrics, `SLOWLOG`, `MEMORY DOCTOR`, alert thresholds      |
| [`supabase-postgres-best-practices`](#supabase-agent-skills) | `supabase/agent-skills` (`Supabase`)   | Database        | Production PostgreSQL indexing, locking, pooling, `EXPLAIN`       |
| [`systematic-debugging`](#obra-superpowers)                  | `obra/superpowers`                     | Discipline      | Root-cause investigation required before proposing any fix        |
| [`verification-before-completion`](#obra-superpowers)        | `obra/superpowers`                     | Discipline      | Fresh command/test evidence required before claiming success      |
| [`audit-context-building`](#trailofbits-skills)              | `trailofbits/skills` (`Trail of Bits`) | Security Audit  | Function-by-function assumption/guarantee mapping pre-audit       |
| [`differential-review`](#trailofbits-skills)                 | `trailofbits/skills` (`Trail of Bits`) | Security Audit  | Risk-first git diff review, blast radius, regression analysis     |
| [`sharp-edges`](#trailofbits-skills)                         | `trailofbits/skills` (`Trail of Bits`) | Security Audit  | Detecting footgun APIs, unsafe defaults, crypto/config traps      |
| [`supply-chain-risk-auditor`](#trailofbits-skills)           | `trailofbits/skills` (`Trail of Bits`) | Security Audit  | Lockfile CVE sweeps, npm publisher/maintainer risk audits         |

---

## BreathAway Internal Skills (`author: Breathaway`) {#breathaway-internal-skills}

All internal skills live under `.agents/skills/` and encode BreathAway's non-obvious architectural conventions so generated code matches production standards on the first pass.

### Architecture, API & Documentation {#architecture-api-documentation}

#### `nestjs-gcp-expert` {#nestjs-gcp-expert}

- **Location:** `.agents/skills/nestjs-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Primary NestJS backend skill enforcing project-specific module layout, Prisma ORM usage, GCP stateless execution rules, strict DTO conventions, and 4-group alphabetized imports.
- **When used:** Any time NestJS modules, services, controllers, DTOs, guards, or interceptors are created or modified.

#### `api-design-expert` {#api-design-expert}

- **Location:** `.agents/skills/api-design-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Enforces RESTful URL/status conventions, `@nestjs/swagger` OpenAPI decorators, standardized `request/` and `response/` DTO contracts, versioning, and load-balancer health endpoints.
- **When used:** Creating or reviewing controllers, endpoints, DTOs, or API contracts.

#### `error-handling-expert` {#error-handling-expert}

- **Location:** `.agents/skills/error-handling-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Governs custom domain exception hierarchies, `GlobalExceptionFilter` and `PrismaExceptionFilter` behavior, structured error logging, and response sanitization so stack traces or PII never leak to clients.
- **When used:** Writing or reviewing `try/catch` blocks, domain exceptions, filters, or guards.

#### `notification-events-expert` {#notification-events-expert}

- **Location:** `.agents/skills/notification-events-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Enforces strict decoupling between domain services and `NotificationsModule`. Services emit typed events via `EventEmitter2` (`BaseService`), while `NotificationEventsListener` handles channel selection, profile lookups, and delivery.
- **When used:** Any feature workflow that notifies a user (auth, purchases, likes, matches, verification, device registration).

#### `nestjs-comment-writer` {#nestjs-comment-writer}

- **Location:** `.agents/skills/nestjs-comment-writer/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Standardizes TSDoc/JSDoc annotations across controllers, services, DTOs, guards, and pipes—explaining **why** business/infrastructure logic exists alongside **what** methods do mechanically.
- **When used:** Documenting new or existing TypeScript backend components.

---

### Database, Security & Observability {#database-security-observability}

#### `prisma-optimizer` {#prisma-optimizer}

- **Location:** `.agents/skills/prisma-optimizer/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Prevents N+1 queries, enforces `select`/`include` discipline, reviews `prisma/schema.prisma` indexing and soft-delete patterns, and guides `$transaction` and Cloud SQL connection pooling usage.
- **When used:** Writing or reviewing Prisma queries, repositories, or schema migrations.

#### `security-reviewer` {#security-reviewer}

- **Location:** `.agents/skills/security-reviewer/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Reviews API security with a pessimistic AppSec lens—covering Firebase Auth / GCP Identity Platform JWT verification, RBAC, IDOR checks, input validation, Secret Manager usage, rate limiting, and CORS.
- **When used:** Creating or auditing guards, auth flows, user-input endpoints, or permission checks.

#### `observability-expert` {#observability-expert}

- **Location:** `.agents/skills/observability-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Standardizes structured JSON logging via BreathAway's Pino `LoggerService` (`src/core/logger/`), `nestjs-cls` correlation/request IDs, `serializeError`, milestone logging, and GCP Cloud Logging / Cloud Trace / Cloud Monitoring readiness.
- **When used:** Adding logging, error telemetry, trace propagation, or monitoring/alerting configuration.

---

### Infrastructure, Testing & Delivery Workflows {#infrastructure-testing-delivery}

#### `devops-gcp-expert` {#devops-gcp-expert}

- **Location:** `.agents/skills/devops-gcp-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Guides stateless Cloud Run deployments, Dockerfiles, Terraform modules (`terraform/`), Secret Manager synchronization, Cloud Scheduler jobs, IAM least privilege, and GitHub Actions CI/CD with Workload Identity Federation.
- **When used:** Modifying `Dockerfile`, `.github/workflows/`, `scripts/deploy/`, or `terraform/**/*.tf`.

#### `test-automation-expert` {#test-automation-expert}

- **Location:** `.agents/skills/test-automation-expert/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Enforces BreathAway's AAA (Arrange-Act-Assert) Jest unit tests and Supertest E2E tests using `jest-mock-extended` for `PrismaService`, plus proper mocking of `LoggerService.forContext`, `ClsService`, `HttpClientService`, and `EventEmitter2`.
- **When used:** Writing or reviewing `*.spec.ts` or E2E test suites.

#### `ai-review` {#ai-review}

- **Location:** `.agents/skills/ai-review/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Replicates `.github/workflows/ai-review.yml` locally by analyzing the current branch diff against `develop` for potential bugs, security issues, performance concerns, and maintainability improvements.
- **When used:** Invoked via `/ai-review` or `/pr-review` before opening a pull request.

#### `resolve-review` {#resolve-review}

- **Location:** `.agents/skills/resolve-review/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Systematically resolves findings produced by `/ai-review` while preserving NestJS, Prisma, GCP, and domain-event boundaries.
- **When used:** Invoked via `/resolve-review` or `/fix-review`.

#### `prepare-for-pull-request` {#prepare-for-pull-request}

- **Location:** `.agents/skills/prepare-for-pull-request/SKILL.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Runs and fixes every CI quality gate from `.github/workflows/tests.yaml` locally (`prisma generate`, Prettier, import organization, ESLint, `tsc --noEmit`, Jest unit tests, and git status checks).
- **When used:** Invoked via `/prepare-for-pull-request` prior to pushing or merging.

#### `use-pnpm` (Workspace Rule) {#use-pnpm}

- **Location:** `.agents/skills/pnpm_force.md`
- **Source:** BreathAway (Internal)
- **Purpose:** Prevents agents from invoking `npm` instead of `pnpm` for package installation or script execution.

---

## Open-Source Skills {#open-source-skills}

Open-source skills complement BreathAway's internal rules with vendor-maintained runtime best practices, engineering discipline, and security auditing workflows. Every external skill is selectively installed (skipping unrelated domains such as smart contracts or AI-agent-memory runtimes) and pinned in `skills-lock.json`.

### Redis (`redis/agent-skills`) {#redis-agent-skills}

- **Source:** [`redis/agent-skills`](https://github.com/redis/agent-skills) (`Redis, Inc.`, MIT, v`0.1.0`)
- **Why we use it:** BreathAway uses `ioredis` (`src/infrastructure/redis/`) for distributed caching, atomic OTP consumption (`getdel`), daily rate-limit counters, and multi-key Lua throttling scripts with mandatory `rediss://` TLS in production.

| Skill                 | Summary & Production Value                                                                                                                            |
| :-------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redis-core`          | Guides data-structure selection (Strings, Hashes, Sets, Sorted Sets, Streams), TTL discipline, and colon-separated key naming conventions.            |
| `redis-connections`   | Prevents per-request connections; enforces pooling/multiplexing, command pipelining, socket timeouts, and `SCAN` instead of blocking `KEYS` commands. |
| `redis-security`      | Enforces TLS (`rediss://`), `requirepass`/ACL least-privilege users, network binding restrictions, and disabling dangerous Redis commands.            |
| `redis-observability` | Covers `INFO` metrics, `SLOWLOG`, `MEMORY DOCTOR`, `CLIENT LIST`, and alert thresholds for memory pressure or connection storms.                      |

:::info Intentionally Excluded from `redis/agent-skills`
We skipped `redis-search`, `redis-semantic-cache`, and all 6 Redis Iris skills (`add-redis-iris`, `add-agent-memory`, etc.) because BreathAway does not run RediSearch/RAG or Redis's AI-agent runtime. `redis-clustering` is omitted while running standalone Redis (`new Redis(redisUrl)`), and should be added only if migrating to Memorystore Cluster (to enforce hash tags on multi-key Lua scripts).
:::

---

### PostgreSQL (`supabase/agent-skills`) {#supabase-agent-skills}

- **Source:** [`supabase/agent-skills`](https://github.com/supabase/agent-skills) (`Supabase`, MIT, v`1.1.1`)
- **Why we use it:** Complements `prisma-optimizer` with deep PostgreSQL engine rules (applicable to both Cloud SQL for PostgreSQL and Supabase).

| Skill                              | Summary & Production Value                                                                                                                                                                                                                                                              |
| :--------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase-postgres-best-practices` | Covers 8 prioritized categories: query plans & partial/covering indexes, connection pooling, RLS & privilege safety, schema/type design, lock contention & deadlocks during live migrations, batching/N+1 prevention, `EXPLAIN ANALYZE` / `pg_stat_statements`, and JSONB optimization. |

---

### Engineering Discipline (`obra/superpowers`) {#obra-superpowers}

- **Source:** [`obra/superpowers`](https://github.com/obra/superpowers)
- **Why we use it:** Prevents agents from guessing at fixes during incidents or claiming tests pass without running them.

| Skill                            | Summary & Production Value                                                                                                                                                  |
| :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `systematic-debugging`           | Enforces _"no fixes without root cause investigation first"_—requiring reproduction, evidence gathering, pattern analysis, and hypothesis testing before editing code.      |
| `verification-before-completion` | Enforces _"evidence before claims, always"_—requiring fresh verification command output (tests, typecheck, build) in the same session before declaring work fixed or ready. |

---

### Security Auditing (`trailofbits/skills`) {#trailofbits-skills}

- **Source:** [`trailofbits/skills`](https://github.com/trailofbits/skills) (`Trail of Bits`)
- **Why we use it:** Adds adversarial security review depth for sensitive BreathAway flows (payments via Razorpay/Cashfree, Firebase Auth, Cloud KMS envelope encryption, and DSAR exports).

| Skill                       | Summary & Production Value                                                                                                                       |
| :-------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit-context-building`    | Maps function assumptions, guarantees, and cross-module dependencies before hunting for vulnerabilities.                                         |
| `differential-review`       | Performs risk-first security reviews of git diffs/PRs, using `git blame`, transitive caller blast-radius analysis, and test-coverage checks.     |
| `sharp-edges`               | Flags error-prone APIs, footgun configurations, and unsafe cryptographic or auth defaults (`secure by default`).                                 |
| `supply-chain-risk-auditor` | Audits direct dependencies and `pnpm-lock.yaml` for version-matched CVEs, abandoned upstreams, npm publisher concentration, and install scripts. |

:::info Intentionally Excluded from `trailofbits/skills`
Smart-contract/blockchain scanners, `c-review`, `rust-review`, `modern-python`, and binary reverse-engineering skills are omitted as they do not apply to this TypeScript/NestJS codebase.
:::

---

## Managing & Auditing Skills {#managing-and-auditing-skills}

### Installing Selected Skills

Always install selectively with `--skill` and target the universal `.agents/skills` directory (`-a universal`) so unsupported agent folders are not created in the repository:

```bash
# Example: installing selected skills from an upstream repository
npx skills add <owner/repo> --skill <skill-name> -a universal
```

### Adding New Internal BreathAway Skills

When creating a new project skill in `.agents/skills/<skill-name>/SKILL.md`, include the standard frontmatter block so authorship is explicit:

```yaml
---
name: <skill-name>
description: <clear trigger conditions and scope>
metadata:
  author: Breathaway
---
```

### Supply-Chain Hygiene

- Prefer **first-party vendor repositories** (e.g., `redis/`, `supabase/`, `trailofbits/`) or well-audited open-source maintainers (`obra/superpowers`).
- Inspect downloaded `SKILL.md` files and bundled scripts before committing them, especially avoiding unverified trending packages from public registries.
- Commit both `.agents/skills/` updates and `skills-lock.json` together in pull requests so the team shares deterministic skill versions.
- Run `pnpm run verify:skills` locally (also enforced in `.github/workflows/tests.yaml`) to verify every locked skill folder in `.agents/skills/` matches its SHA-256 `computedHash` in `skills-lock.json` and catch manual tampering.
