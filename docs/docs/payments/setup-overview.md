---
sidebar_position: 1
---

# Payment Gateways Setup Overview (Dev & Prod)

This runbook explains how to provision, configure, and replicate all three web payment gateways (**Stripe**, **Razorpay**, and **Cashfree**) across BreathAway's **Development (`breathaway-development`)** and **Production (`breathaway`)** environments.

For the underlying backend architecture, state machines, and idempotency guarantees, see [Web Payments Architecture & Gateway Orchestration](../architecture/payments.md).

---

## Environment Mapping (`dev` vs. `prod`)

| Setting | Development (`dev`) | Production (`prod`) |
| :--- | :--- | :--- |
| **GCP Project ID** | `breathaway-development` | `breathaway` |
| **Gateway Mode** | **Test / Sandbox** | **Live / Production** |
| **Frontend `APP_URL`** | `https://dev.breathaway.app/app` | `https://breathaway.app/app` |
| **Cloud Run Backend URL** | `https://backend-service-54c574542a-el.a.run.app` *(or custom API domain)* | `https://backend-service-iluznymhka-el.a.run.app` *(or custom API domain)* |
| **Secret Manager Label** | `section=payments,env=sandbox` | `section=payments,env=prod` |
| **Prisma Migration Command** | `pnpm run migrate:dev` | `pnpm run migrate:prod` |
| **Terraform Apply Command** | `pnpm run terraform:apply:dev` | `pnpm run terraform:apply:prod` |

---

## Gateway Comparison Matrix

| Gateway | Primary Use | Action Type | Client Verification | Webhook Endpoint | Webhook Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **[Stripe](./stripe-setup.md)** | India + International (`INR`, `USD`, etc.) | `sdk` (`ui_mode: 'embedded_page'`, `clientSecret`) | Server-side session poll (`fetchOrderStatus`) | `POST /api/v1/webhooks/payments/stripe` | `stripe-signature` via `STRIPE_WEBHOOK_SECRET` (`whsec_...`) |
| **[Razorpay](./razorpay-setup.md)** | India + International (`INR`, `USD`) | `sdk` (`keyId`, `gatewayOrderId`) | Client HMAC-SHA256 (`razorpay_signature`) | `POST /api/v1/webhooks/payments/razorpay` | `X-Razorpay-Signature` via `RAZORPAY_WEBHOOK_SECRET` |
| **[Cashfree](./cashfree-setup.md)** | India (`INR`) | `sdk` (`keyId`, `paymentSessionId`) | Server-side order poll (`fetchOrderStatus`) | `POST /api/v1/webhooks/payments/cashfree` | `x-webhook-signature` + `x-webhook-timestamp` via `CASHFREE_SECRET_KEY` |

---

## Complete Secret Inventory

Every payment gateway secret is synced across `GcpSecretName` (`src/common/enums/gcp-secret-name.enum.ts`), `terraform/modules/backend/secrets.tf`, `scripts/deploy/common.secrets.sh`, and `scripts/setup/setup-secrets.sh`:

| Provider | Env Variable | GCP Secret Manager ID | Key Format (`dev` / `prod`) | Source |
| :--- | :--- | :--- | :--- | :--- |
| **Stripe** | `STRIPE_PUBLISHABLE_KEY` | `stripe-publishable-key` | `pk_test_...` / `pk_live_...` | Stripe Dashboard → Developers → API keys |
| **Stripe** | `STRIPE_SECRET_KEY` | `stripe-secret-key` | `rk_test_...` (`sk_test_...`) / `rk_live_...` | Stripe Dashboard → Developers → API keys (Restricted Key) |
| **Stripe** | `STRIPE_WEBHOOK_SECRET` | `stripe-webhook-secret` | `whsec_...` | Stripe Dashboard → Developers → Webhooks (Signing secret) |
| **Razorpay** | `RAZORPAY_KEY_ID` | `razorpay-key-id` | `rzp_test_...` / `rzp_live_...` | Razorpay Dashboard → Account & Settings → API Keys |
| **Razorpay** | `RAZORPAY_KEY_SECRET` | `razorpay-key-secret` | Generated secret string | Razorpay Dashboard → Account & Settings → API Keys |
| **Razorpay** | `RAZORPAY_WEBHOOK_SECRET` | `razorpay-webhook-secret` | Self-generated 64-hex string | Generated locally (`openssl rand -hex 32`) & pasted into Razorpay |
| **Cashfree** | `CASHFREE_APP_ID` | `cashfree-app-id` | `TEST...` / live App ID | Cashfree PG Dashboard → Developers → API Keys |
| **Cashfree** | `CASHFREE_SECRET_KEY` | `cashfree-secret-key` | `cfsk_ma_test_...` / `cfsk_ma_prod_...` | Cashfree PG Dashboard → Developers → API Keys |

---

## End-to-End Replication Checklist (New Environment)

Follow this exact sequence whenever setting up or replicating payments in `dev` or `prod`:

1. **Create Secret Shells in GCP Secret Manager:**
   ```bash
   bash scripts/setup/setup-secrets.sh --env=dev   # or --env=prod
   ```
2. **Provision Keys & Webhooks in Each Provider Portal:**
   * [Stripe Setup Guide](./stripe-setup.md)
   * [Razorpay Setup Guide](./razorpay-setup.md)
   * [Cashfree Setup Guide](./cashfree-setup.md)
3. **Upload Secret Versions to GCP Secret Manager** (never pass raw secrets as CLI history args — pipe via stdin or a temporary file):
   ```bash
   printf '%s' 'VALUE' | gcloud secrets versions add <secret-id> \
     --project=<PROJECT_ID> \
     --data-file=-
   ```
4. **Apply Terraform IAM Bindings** (grants `roles/secretmanager.secretAccessor` to both `backend-service` and `maintenance-runner`):
   ```bash
   pnpm run terraform:plan:dev   # or terraform:plan:prod
   pnpm run terraform:apply:dev  # or terraform:apply:prod
   ```
5. **Run Database Migrations** (creates/updates `PaymentGateway` enum and `PaymentGatewayRoute` table):
   ```bash
   pnpm run migrate:dev          # or pnpm run migrate:prod
   ```
6. **Deploy Backend & Maintenance Services** (mounts pinned secret versions via `deploy.sh`).
7. **Configure Runtime Routing in Admin Portal:**
   * `POST /api/v1/admin/payments/routes` to add `STRIPE`, `RAZORPAY`, or `CASHFREE` per `countryCode` (`IN`, `US`, etc.).
   * `PUT /api/v1/admin/payments/routes/reorder` to set Step 1 / Step 2 / Step 3 priority without redeploying.
   * `PATCH /api/v1/admin/payments/routes/:id/toggle` to enable or circuit-break a gateway in real time.
