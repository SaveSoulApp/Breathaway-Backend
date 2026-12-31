---
sidebar_position: 1
title: Admin & Operations Overview
description: Operational playbooks, security tiers, and non-technical guides for BreathAway administrators, finance ops, and trust & safety teams.
---

# 🛡️ Admin & Operations Hub

The **Admin** section bridges backend architecture and day-to-day platform operations. Each guide explains **what the system does in plain language**, **what state transitions and database records to inspect**, and **how operators should evaluate edge cases** alongside exact API endpoints and security requirements.

---

## 📚 Operational Guides

| Guide                                                                      | Audience                                          | What It Covers                                                                                                                                                                                                                                                                                                                                        |
| :------------------------------------------------------------------------- | :------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[Payments, Refunds & Chargebacks](./payments.md)**                       | Finance Ops, Trust & Safety, Support, Engineering | How web payments occur, currency parity & gateway capabilities, full order/transaction state transitions, merchant refunds vs. pre-dispute inquiries vs. formal chargebacks, time-aware credit clawbacks, like/match voiding & expiry-aware restoration, dispute `WON`/`LOST`/`CLOSED` resolution, admin endpoints, ops alerts, and fraud evaluation. |
| **[Subscription Plans & Pricing](../modules/subscription-plans-admin.md)** | Product, Finance Ops, Engineering                 | Managing localized plans, geo-pricing, promo discount windows, and bi-temporal price audit history.                                                                                                                                                                                                                                                   |
| **[Admin & Step-Up Security Architecture](../modules/admin.md)**           | Engineering, Security Ops                         | Google OIDC + GCP IAM authentication, `@RequireAdminTotp` security tiers (`Tier 1`, `'session'`, `'action'`), user directory search, and account teardown.                                                                                                                                                                                            |

---

## 🔐 Accessing Protected Admin Endpoints

All administrative endpoints enforce **Google OIDC + GCP IAM** via `AdminOidcAuthGuard` (`@ApiBearerAuth('gcp-oidc')`) and per-route TOTP step-up rules (`@RequireAdminTotp`):

- **Tier 1 (OIDC Only)**: Read-only analytics (`/api/v1/reports/*`), gateway route reads (`GET /api/v1/admin/payments/routes`), and subscription catalog reads.
- **Tier 2 (`'session'` — 15-minute `x-admin-stepup-token` or fresh `x-admin-totp`)**: PII and financial investigation endpoints, including:
  - `GET /api/v1/admin/payments/disputes`
  - `GET /api/v1/admin/payments/orders/:orderId/timeline`
  - `GET /api/v1/admin/transactions`
  - `POST /api/v1/admin/users/search`
- **Tier 3 (`'action'` — fresh single-use `x-admin-totp`)**: High-blast-radius mutations, including:
  - `POST /api/v1/admin/payments/disputes/:disputeId/resolve`
  - `POST /api/v1/admin/payments/disputes/:disputeId/lift-hold`
  - Manual credit adjustments, account deletion, route toggles/reorders, and pricing changes.
