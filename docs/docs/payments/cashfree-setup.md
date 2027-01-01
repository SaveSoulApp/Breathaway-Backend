---
sidebar_position: 4
---

# Cashfree Setup Guide (Dev & Prod)

BreathAway integrates **Cashfree Payment Gateway (PG v2)** via the official `cashfree-pg` Node.js SDK (`CashfreeGateway` in `src/modules/payments/gateways/cashfree/cashfree.gateway.ts`).

Cashfree uses **only 2 credentials** (`CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY`)—the same `CASHFREE_SECRET_KEY` is used both for server-to-server PG API calls and for verifying inbound webhook signatures.

---

## Environment Switching (Sandbox vs. Production)

- In the **Cashfree Merchant Dashboard**, select **Payment Gateway** from the product switcher and toggle between **Test / Sandbox** (for `breathaway-development`) and **Production / Live** (for `breathaway`).
- In code, `CashfreeGateway` selects `CFEnvironment.PRODUCTION` when `isProductionEnvironment(configService)` is `true` and `CFEnvironment.SANDBOX` otherwise.

---

## Step 1: Get API Credentials (`CASHFREE_APP_ID` & `CASHFREE_SECRET_KEY`)

1. Open the **Cashfree Merchant Dashboard** and switch to **Payment Gateway**.
2. Ensure you are in the right environment (**Test** for Dev, **Production** for Prod).
3. Go to **Developers → API Keys** (under **Payment Gateway**).
4. Click **Generate API Keys** (or view your active key pair):
   - **Client ID / App ID** → store as **`CASHFREE_APP_ID`** (`cashfree-app-id` in GCP Secret Manager).
   - **Client Secret / Secret Key** → store as **`CASHFREE_SECRET_KEY`** (`cashfree-secret-key` in GCP Secret Manager).

:::important Cloud Run IP Whitelisting & `APP_URL`

1. **IP Whitelisting:** Because Cloud Run instances use dynamic egress IPs unless routed through a fixed Cloud NAT gateway, keep **API IP Whitelisting** disabled in Cashfree (or whitelist your static Cloud NAT egress IP if enabled).
2. **`APP_URL` Return Redirect:** `CashfreeGateway.createOrder()` sets `order_meta.return_url` to `${APP_URL}/pay/return?order_id={order_id}` (defaulting to `https://breathaway.app/app`). Make sure `APP_URL` matches your environment (`https://dev.breathaway.app/app` in Dev, `https://breathaway.app/app` in Prod) and that your domain is whitelisted in Cashfree if domain-whitelisting is enabled on your Cashfree account.

:::

---

## Step 2: Configure the Webhook

Cashfree signs webhooks using your `CASHFREE_SECRET_KEY` (no separate webhook secret is needed).

1. In the **Cashfree Payment Gateway Dashboard**, go to **Developers → Webhooks**.
2. Click **Add Webhook URL** (or **Configure**).
3. Enter the **Webhook URL**:
   - **Dev:** `https://<dev-api-domain>/api/v1/webhooks/payments/cashfree`
   - **Prod:** `https://<prod-api-domain>/api/v1/webhooks/payments/cashfree`
4. Select API / Webhook Version **`2023-08-01`** (PG v2 format — emits `data.order.order_id` and `data.payment.cf_payment_id`).
5. Enable these events:
   - `PAYMENT_SUCCESS_WEBHOOK`
   - `ORDER_PAID`
   - `PAYMENT_FAILED_WEBHOOK`
   - `PAYMENT_USER_DROPPED_WEBHOOK`
   - `REFUND_STATUS_WEBHOOK`
   - `DISPUTE_CREATED`
   - `DISPUTE_UPDATED`
   - `DISPUTE_CLOSED`
6. Save and click **Test Webhook** in the Cashfree Dashboard—our endpoint acknowledges dashboard test pings with `200 OK` (`{ "status": "ok" }`) after `CashfreeWebhookGuard` (`src/modules/webhooks/guards/cashfree-webhook.guard.ts`) verifies `x-webhook-signature` and `x-webhook-timestamp` (5-minute tolerance window).

---

## Step 3: Upload Secrets, Apply Terraform & Enable Route

1. Ensure the secrets exist in GCP Secret Manager (`bash scripts/setup/setup-secrets.sh --env=<dev|prod>`).
2. Upload values for `cashfree-app-id` and `cashfree-secret-key` in Secret Manager.
3. Run Terraform so `backend-service` and `maintenance-runner` receive `roles/secretmanager.secretAccessor`:
   ```bash
   pnpm run terraform:apply:dev   # or terraform:apply:prod
   ```
4. Verify or configure the Cashfree route in the Admin Portal (`POST /api/v1/admin/payments/routes` with `"gateway": "CASHFREE"`).
