---
sidebar_position: 18
---

# Reports Module

The `ReportsModule` provides Google OIDC-protected executive analytics, KPI summary cards, user demographic breakdowns, viral engagement funnels, multi-currency financial intelligence, and time-series chart trends for administrative dashboards.

---

## 📋 Purpose & Responsibilities

- **Executive Dashboard KPIs (`GET /api/v1/reports/summary`)**: Aggregates top-level platform cards (registered/active users, gross revenue across `GROSS_PURCHASE_STATUSES`, subscriptions, viral backlog, matches, and chat activity).
- **Demographics & Client Telemetry (`GET /api/v1/reports/users`)**: Computes gender distributions, age brackets (`18-24`, `25-34`, `35-44`, `45+`), country splits, and active device platform/app-version breakdowns.
- **Social Engagement & Viral Loop (`GET /api/v1/reports/engagement`)**: Measures claimed vs. unclaimed ("ghost") viral identities, like status funnels, mutual match intent pairings, chat room activity, and safety blocks.
- **Financial & Gateway Intelligence (`GET /api/v1/reports/financial`)**: Summarizes multi-currency gross revenue across `GROSS_PURCHASE_STATUSES` (`COMPLETED`, `REFUNDED`, `DISPUTED`, `CHARGED_BACK` — preventing double-subtraction when `Transaction.status` stays synced with order state) alongside `totalRefunded`, `totalChargebacks` (excluding won disputes whose `CHARGEBACK` rows are marked `FAILED`), and `totalNet` (`totalGross - totalRefunded - totalChargebacks`), payment gateway splits (`REVENUECAT`, `RAZORPAY`, `CASHFREE`, `STRIPE`, `DECENTRO`), client channel splits (`IOS`, `ANDROID`, `WEB`), checkout order conversion/lifecycle breakdowns (including `partiallyRefunded`, `disputed`, and `chargedBack`), credit ledger breakdowns (including `refund`, `chargeback`, and `disputeReversal`), and active subscriptions.
- **Time-Series Chart Trends (`GET /api/v1/reports/trends`)**: Generates interval-bucketed timelines (`day`, `week`, `month`) across selectable metrics (`users`, `revenue`, `likes`, `matches`, `messages`, `orders`).
- **Consolidated Legacy Reports (`GET /api/v1/reports/total`, `GET /api/v1/reports/timeframe`)**: Full and timeframe-bounded aggregate snapshots sharing `GROSS_PURCHASE_STATUSES` for gross revenue consistency and enriched with `WEB` platform splits and like/match status breakdowns.

---

## 🔐 Security & Access Control

All routes in `ReportsController` (`src/modules/reports/reports.controller.ts`) sit under `/api/v1/reports`, bypass mobile client headers via `@SkipClientIdentity()`, and enforce class-level `@UseGuards(AdminOidcAuthGuard)` with `@ApiBearerAuth('gcp-oidc')`.

---

## 🏗 Analytics Pipeline Architecture

```mermaid
flowchart LR
    Admin[Admin Dashboard / Looker / CLI] -->|"Bearer Google OIDC"| Guard[AdminOidcAuthGuard]
    Guard --> Ctrl[ReportsController<br/>/api/v1/reports/*]
    Ctrl --> Svc[ReportsService]

    subgraph PostgreSQL["PostgreSQL (Cloud SQL)"]
        Prisma["Prisma Aggregations<br/>(count, groupBy, aggregate)"]
        RawSQL["prisma.$queryRaw<br/>(Date-Bucketed Trends & Cross-Relation Joins)"]
    end

    Svc -->|"KPIs, Funnels, Financials"| Prisma
    Svc -->|"date_trunc() Time-Series & Identity Joins"| RawSQL
```

---

## 🧠 Business Logic & Core Concepts

### 1. Timeframe Filtering (`GetReportRequestDto`)

Endpoints accept optional `startDate` and `endDate` ISO timestamps to bound aggregations to a reporting window. When omitted on `/summary`, `/users`, `/engagement`, `/financial`, or `/total`, queries cover lifetime records (with active/current states computed as of `now`).

### 2. Interval-Bucketed Time Series (`GetReportTrendsRequestDto`)

`GET /api/v1/reports/trends` accepts:

- **`interval`** (`ReportTrendInterval`): `'day'` (default), `'week'`, or `'month'`.
- **`metric`** (`ReportTrendMetric`): `'users'`, `'revenue'`, `'likes'`, `'matches'`, `'messages'`, or `'orders'`.
- **`startDate` / `endDate`**: Optional window bounds.

Using PostgreSQL `date_trunc` via `prisma.$queryRaw`, the service buckets counts or revenue sums directly in the database rather than loading raw rows into Node.js memory.

### 3. Raw SQL for Cross-Relation Aggregations

Because Prisma's `groupBy` does not natively join across foreign keys (e.g., grouping `Like` rows by `targetIdentity.type`), `ReportsService` uses parameterized `prisma.$queryRaw` queries alongside standard Prisma `count`/`aggregate`/`groupBy` calls.

---

## 📡 API Endpoints & Response Contracts

Route Prefix: `/api/v1/reports`

| Endpoint                         | Query DTO                   | Response DTO                  | Purpose                                                     |
| :------------------------------- | :-------------------------- | :---------------------------- | :---------------------------------------------------------- |
| `GET /api/v1/reports/summary`    | `GetReportRequestDto`       | `ReportSummaryResponseDto`    | Executive KPI banner totals                                 |
| `GET /api/v1/reports/users`      | `GetReportRequestDto`       | `ReportUsersResponseDto`      | Gender, age brackets, geography, and device/version splits  |
| `GET /api/v1/reports/engagement` | `GetReportRequestDto`       | `ReportEngagementResponseDto` | Viral identities, like funnel, matches, chats, and blocks   |
| `GET /api/v1/reports/financial`  | `GetReportRequestDto`       | `ReportFinancialResponseDto`  | Multi-currency revenue, gateways, channels, and conversions |
| `GET /api/v1/reports/trends`     | `GetReportTrendsRequestDto` | `ReportTrendsResponseDto`     | Time-bucketed points for bar and line charts                |
| `GET /api/v1/reports/total`      | —                           | `ReportTotalResponseDto`      | Lifetime consolidated administrative snapshot               |
| `GET /api/v1/reports/timeframe`  | `GetReportRequestDto`       | `ReportTimeframeResponseDto`  | Timeframe-bounded consolidated administrative snapshot      |

---

## 🛠 File & Class Definitions

- **`ReportsController` (`src/modules/reports/reports.controller.ts`)**: Exposes the 7 OIDC-protected analytics routes under `/api/v1/reports`.
- **`ReportsService` (`src/modules/reports/reports.service.ts`)**: Executes parallel Prisma aggregations and parameterized `$queryRaw` analytics queries.
- **Request DTOs**: `GetReportRequestDto`, `GetReportTrendsRequestDto` (`src/modules/reports/dto/request/`).
- **Response DTOs**: `ReportSummaryResponseDto`, `ReportUsersResponseDto`, `ReportEngagementResponseDto`, `ReportFinancialResponseDto`, `ReportTrendsResponseDto`, `ReportTotalResponseDto`, `ReportTimeframeResponseDto` (`src/modules/reports/dto/response/`).
