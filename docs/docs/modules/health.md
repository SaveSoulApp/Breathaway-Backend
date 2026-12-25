---
sidebar_position: 9
---

# Health Module

The `HealthModule` uses NestJS `@nestjs/terminus` to verify the operational state of the backend service and its dependencies, providing differentiated liveness and readiness probes for Google Cloud Run and Kubernetes load balancers.

---

## 📋 Purpose & Responsibilities

- **Liveness Probing (`/health`)**: Fast, non-blocking check validating that the Node.js event loop is spinning and heap/RSS memory usage remains within configured thresholds. It deliberately avoids calling downstream database or cache services so that transient downstream blips do not cause orchestrators to terminate healthy containers.
- **Readiness Probing (`/ready`)**: Traffic admission check verifying PostgreSQL database and Redis cache connectivity before Cloud Run routes production traffic to the container revision.
- **Stateless Cloud Run Architecture**: Bypasses mobile client identity headers via `@SkipClientIdentity()`, allowing GCP infrastructure health checks to execute without credentials.

---

## 🧠 Business Logic & Core Concepts

### 1. Differentiated Probing Strategy

```mermaid
flowchart TD
    subgraph GCP Cloud Run / Load Balancers
        Live["GET /health (Liveness)"]
        Ready["GET /ready (Readiness)"]
    end

    subgraph HealthController
        HC["HealthController (@HealthCheck())"]
        Mem["MemoryHealthIndicator<br/>(Heap &lt; 300MB, RSS &lt; 500MB)"]
        DB["DatabaseHealthIndicator<br/>(Prisma SELECT 1)"]
        Redis["RedisHealthIndicator<br/>(ioredis ping / safe null-check)"]
    end

    Live -->|"Validates Process Health"| HC
    Ready -->|"Validates Dependencies"| HC

    HC --> Mem
    HC --> DB
    HC --> Redis
```

#### A. Liveness Probe (`GET /health`)

- **Memory (Heap)**: Ensures Node.js V8 heap usage is under 1GiB.
- **Memory (RSS)**: Ensures Resident Set Size is under 1.5GiB (calibrated for 2Gi Cloud Run container allocation).
- **Result**: Responds with HTTP `200 OK` and `{ status: 'ok', info: { memory_heap: { status: 'up' }, memory_rss: { status: 'up' } } }`.

#### B. Readiness Probe (`GET /ready`)

- **Database (`DatabaseHealthIndicator`)**: Executes a lightweight `SELECT 1` query via `PrismaService` to verify the PostgreSQL connection pool is responsive. Internal pool saturation metrics (`getPoolStatus()`) and raw driver error messages are intentionally omitted from the unauthenticated `/ready` HTTP payload and logged internally instead.
- **Cache (`RedisHealthIndicator`)**: Pings Redis via `RedisService`. In non-production environments when Redis is unconfigured (`REDIS_URL` omitted), it reports `up` with `{ enabled: false }` rather than failing the readiness probe; in production (`NODE_ENV=production` or `DEPLOYMENT_ENV=production`), unconfigured Redis reports `down`. On ping failure it logs a structured warning internally and reports `down` without exposing raw driver errors.
- **Rate Limiting on `/ready`**: While `/health` applies `@SkipAllThrottles()` for high-frequency liveness checks, `/ready` enforces a dedicated `@Throttle` (`short`: 10/1s, `medium`: 30/10s, `long`: 100/60s) to protect PostgreSQL and Redis from unauthenticated probe flooding.
- **Probe Overhead & Frequency**: In Cloud Run, readiness probes gate container startup and traffic shifting (typical probe interval: 10–15s). High-frequency uptime monitors should target the zero-IO liveness probe (`/health`), reserving `/ready` for traffic admission.
- **Result**: Returns HTTP `200 OK` if all dependencies are healthy, or `503 Service Unavailable` if PostgreSQL or Redis is degraded.

---

## 🛠 File & Class Definitions

### Controller

- **`HealthController` (`src/modules/health/health.controller.ts`)**:
  - `@SkipClientIdentity()`: Bypasses mobile device and app-version verification headers.
  - `@Get('health')` (`@SkipAllThrottles()`): Liveness probe.
  - `@Get('ready')` (`@Throttle({ short: 10/1s, medium: 30/10s, long: 100/60s })`): Readiness probe.

### Indicators

- **`DatabaseHealthIndicator` (`src/modules/health/indicators/database.health.ts`)**: Verifies PostgreSQL responsiveness via Prisma.
- **`RedisHealthIndicator` (`src/modules/health/indicators/redis.health.ts`)**: Verifies Redis responsiveness with null-safe handling.

---

## 🔄 Public APIs

| Route     | Method | Purpose                                  | Success Status | Failure Status            |
| :-------- | :----- | :--------------------------------------- | :------------- | :------------------------ |
| `/health` | `GET`  | Container liveness (Memory & event loop) | `200 OK`       | `503 Service Unavailable` |
| `/ready`  | `GET`  | Traffic readiness (Database & Redis)     | `200 OK`       | `503 Service Unavailable` |
