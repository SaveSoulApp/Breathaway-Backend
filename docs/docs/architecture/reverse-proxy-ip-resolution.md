---
sidebar_position: 13
title: Reverse Proxy Trust & Client IP Resolution Architecture
description: Comprehensive architectural record detailing bounded reverse proxy trust configuration, multi-hop proxy topologies in Cloud Run, and rightmost-hop client IP extraction.
---

# Reverse Proxy Trust & Client IP Resolution Architecture

This document serves as the authoritative architectural record and operational guide governing reverse proxy trust and client IP resolution across the BreathAway backend.

---

## 🎯 Executive Summary & Architectural Invariant

> [!IMPORTANT]
> **Bounded Proxy Trust + Authoritative Rightmost Hop**:
>
> Express reverse proxy trust is **strictly bounded** via `TRUST_PROXY_HOPS` (`configureSecurity()` in `src/config/security.config.ts`), defaulting to **`1`** (Google Front End / Cloud Run ingress) and configurable to **`2`** when an External HTTPS Application Load Balancer fronts Cloud Run. Never set `app.set('trust proxy', true)`.
>
> Setting `trust proxy: true` trusts arbitrary client-supplied `X-Forwarded-For` entries, and trusting `CF-Connecting-IP` or `X-Real-IP` on direct `.a.run.app` ingress allows any client to forge their source IP—bypassing IP rate limiting and poisoning `UserSession.ipAddress`.
>
> Instead, BreathAway combines bounded `TRUST_PROXY_HOPS` with `extractClientIp()` (`src/common/utils/request.utils.ts`), which validates every candidate via `net.isIP()`, ignores spoofable `CF-Connecting-IP` and `X-Real-IP` headers, and walks `X-Forwarded-For` **from right to left** to select the rightmost valid non-internal IP appended by Google infrastructure.

---

## 🏛 Multi-Hop Production Topology

In cloud production deployments, incoming requests traverse Google Front End (GFE) and optionally a Google Cloud External HTTPS Load Balancer (configured in `terraform/modules/backend/load-balancer.tf`):

```mermaid
flowchart TD
    subgraph Clients["Originating Clients"]
        MOB["BreathAway Mobile App (iOS / Android)"]
        WEB["BreathAway Web App (Desktop / Mobile Browser)"]
        ATT["Potential Malicious Actor (Forged Leftmost XFF / X-Real-IP)"]
    end

    subgraph GcpNetwork["Layer 1: Google Cloud Platform Infrastructure"]
        GCLB["Optional: External HTTPS ALB + Cloud Armor WAF<br/>(TRUST_PROXY_HOPS=2)"]
        GFE["Google Front End (GFE) / Cloud Run Ingress<br/>Appends authoritative TCP peer IP on the right of X-Forwarded-For<br/>(TRUST_PROXY_HOPS=1)"]
    end

    subgraph ContainerTier["Layer 2: Cloud Run Execution Environment"]
        EXPRESS["Express HTTP Server (`app.set('trust proxy', TRUST_PROXY_HOPS)`)<br/>Bounded hop count, preserves HTTPS protocol & req.ip"]
        EXTRACT["Deterministic IP Resolver (`extractClientIp`)<br/>net.isIP() validation + Rightmost Public XFF Hop"]
        SESS["UserSession Table (`ipAddress`)"]
        PG["Payment Gateways (Cashfree / Razorpay Risk Engines)"]
        THROT["ThrottlerGuard (Distributed Redis Rate Limiter)"]
    end

    MOB --> GFE
    WEB --> GFE
    MOB -.->|"Optional ALB Domain"| GCLB
    WEB -.->|"Optional ALB Domain"| GCLB
    ATT -.->|"Spoofed X-Real-IP / Leftmost X-Forwarded-For"| GFE
    GCLB --> GFE
    GFE -->|"Internal Private Hop (169.254.x.x / 10.x.x.x)"| EXPRESS

    EXPRESS --> EXTRACT
    EXTRACT --> SESS
    EXTRACT --> PG
    EXTRACT --> THROT
```

---

## ⚠️ Why `trust proxy: true` and Edge-Header Trust Were Removed

1. **Spoofable `CF-Connecting-IP` / `X-Real-IP` on Direct Cloud Run Ingress**: Without Cloudflare or an isolated edge terminating every connection exclusively, any caller hitting `*.a.run.app` directly can send `CF-Connecting-IP: 1.2.3.4` or `X-Real-IP: 1.2.3.4`. Trusting those headers enabled trivial rate-limit evasion and IP spoofing in `UserSession` and payment metadata.
2. **Spoofable Leftmost `X-Forwarded-For` Entries**: Clients can send a forged `X-Forwarded-For: 1.2.3.4` header. GFE/ALB **appends** the true TCP peer IP on the **right** (`1.2.3.4, <true-client-ip>`). Walking `X-Forwarded-For` from left to right selected the attacker's forged `1.2.3.4`; walking **from right to left** (skipping internal/link-local GCP hops) guarantees the rightmost authoritative public IP is selected.
3. **Header Injection into Redis / Outbound URLs**: Unvalidated forwarding strings (`../../batch`, non-IP tokens) could otherwise propagate into Redis throttler keys or `IpGeolocationService` URL paths. Every candidate is now validated via Node's `net.isIP()` in `cleanIp()`.

---

## 🛡️ The Solution: Bounded `TRUST_PROXY_HOPS` & Rightmost IP Extraction

1. **Express Layer (`src/config/security.config.ts`)**:

   ```typescript
   export function configureSecurity(
     app: NestExpressApplication,
     configService?: ConfigService,
   ): void {
     const trustProxyHops =
       configService?.get<number>('TRUST_PROXY_HOPS', 1) ?? 1;
     app.set('trust proxy', trustProxyHops);

     app.use(createSecurityMiddleware());
   }
   ```

   - `TRUST_PROXY_HOPS` is validated in `envValidationSchema` (`Joi.number().integer().min(0).max(10).default(1)`).
   - Default `1` corresponds to direct Cloud Run GFE ingress; set `TRUST_PROXY_HOPS=2` when routing behind the External HTTPS Load Balancer (`terraform/modules/backend/load-balancer.tf`).

2. **Resolution Layer (`src/common/utils/request.utils.ts`)**:
   All internal services, guards, interceptors, and decorators call `extractClientIp(req)`:
   - **Step 1 — `X-Forwarded-For` (Right-to-Left Public Hop)**: Splits comma-separated entries, normalizes and validates each via `cleanIp()` (which strips ports, strips `::ffff:` IPv4-mapped prefixes, and requires `net.isIP(candidate) !== 0`), and scans **from right to left** for the first entry where `!isInternalOrLinkLocal(ip)`. If all valid entries are internal (e.g. local dev), falls back to the rightmost valid entry.
   - **Step 2 — `req.ip`**: Uses Express's hop-bounded `req.ip` validated through `cleanIp()`.
   - **Step 3 — `req.socket.remoteAddress`**: Direct TCP socket fallback validated through `cleanIp()`.

---

## 🔍 Internal, CGNAT, & Link-Local Hop Sanitization (`isInternalOrLinkLocal`)

`isInternalOrLinkLocal()` (`src/common/utils/request.utils.ts`) filters out non-routable and internal infrastructure hops:

- **Loopback**: `127.0.0.0/8`, `::1`, `localhost`
- **Link-Local & Cloud Metadata**: `169.254.0.0/16` (GCP/AWS metadata and virtual bridge routers)
- **RFC 1918 Private Ranges**: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
- **Carrier-Grade NAT (RFC 6598)**: `100.64.0.0/10`
- **IPv6 Local / Link-Local**: `fe80::/10`, `fc00::/7` (`fc..` / `fd..`)
- **Unspecified Addresses**: `0.0.0.0`, `::`

`IpGeolocationService` (`src/infrastructure/ip-geolocation/ip-geolocation.service.ts`) reuses `cleanIp()` and `isInternalOrLinkLocal()` to reject malformed or non-public IPs before querying IPinfo, and transmits `IPINFO_TOKEN` in the `Authorization: Bearer` header rather than URL query parameters.

---

## 🧪 Automated Verification Suite

This architecture is verified by 14 unit tests in `src/common/tests/utils/request.utils.spec.ts`:

| Scenario Tested                                          | Verified Outcome                                                         |
| :------------------------------------------------------- | :----------------------------------------------------------------------- |
| Spoofable `CF-Connecting-IP` and `X-Real-IP` present     | Ignored; prefers `X-Forwarded-For` or falls back to `req.ip`             |
| Multi-hop `X-Forwarded-For` with spoofed leftmost IP     | Selects rightmost public IP (`44.192.105.200`)                           |
| Trailing internal link-local / loopback hops on right    | Skips `169.254.1.1` and selects rightmost public IP (`49.43.243.125`)    |
| All `X-Forwarded-For` entries internal (local dev)       | Falls back gracefully to rightmost valid entry (`10.0.0.1`)              |
| Non-IP header injection (`../../batch`, `user:123:evil`) | Rejected by `net.isIP()`; falls back to valid `req.socket.remoteAddress` |
| Port number & bracketed IPv6 sanitization                | Strips IPv4 ports and `[2001:db8::1]:8080` brackets cleanly              |

---

## 📋 Evaluation Guidelines for Future Reviews

1. **Keep `TRUST_PROXY_HOPS` bounded**: Never revert to `app.set('trust proxy', true)`. Increase `TRUST_PROXY_HOPS` only when adding a verified proxy hop (e.g. `2` for External HTTPS ALB + GFE).
2. **Never trust `CF-Connecting-IP` or `X-Real-IP` on unisolated Cloud Run ingress**: Only `X-Forwarded-For` rightmost non-internal hops and bounded `req.ip` are authoritative.
3. **Always use `extractClientIp(req)`**: Never read raw `req.headers['x-forwarded-for']` or `req.ip` directly in business logic, guards, or controllers.
