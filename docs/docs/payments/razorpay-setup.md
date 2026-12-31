---
sidebar_position: 3
---

# Razorpay Setup Guide (Dev & Prod)

BreathAway integrates **Razorpay** via the official `razorpay` Node.js SDK (`RazorpayGateway`) for Indian and international web checkouts using Razorpay's standard checkout modal (`action.type === 'sdk'`).

---

## Environment Switching (Test Mode vs. Live Mode)

- In the **Razorpay Dashboard**, use the top banner toggle to switch between **Test Mode** (for `breathaway-development`) and **Live Mode** (for `breathaway` production).
- Test Mode keys start with `rzp_test_...`; Live Mode keys start with `rzp_live_...`.

---

## Step 1: Generate API Keys (`RAZORPAY_KEY_ID` & `RAZORPAY_KEY_SECRET`)

1. Log in to the **Razorpay Dashboard** and select **Test Mode** (for Dev) or **Live Mode** (for Prod).
2. Navigate to **Account & Settings** (left sidebar) → **Website and app settings → API Keys** (or **Settings → API Keys**).
3. Click **Generate Key** (or **Regenerate Key** if rotating).
4. Razorpay displays two values once (download the CSV/JSON backup immediately):
   - **Key Id** (`rzp_test_...` / `rzp_live_...`) → store as **`RAZORPAY_KEY_ID`** (`razorpay-key-id` in GCP Secret Manager).
   - **Key Secret** → store as **`RAZORPAY_KEY_SECRET`** (`razorpay-key-secret` in GCP Secret Manager).

> `RAZORPAY_KEY_ID` is browser-safe (`action.keyId`). `RAZORPAY_KEY_SECRET` never leaves the server and is used both for `orders.create` and client-side HMAC verification (`HMAC-SHA256(keySecret, "{razorpay_order_id}|{razorpay_payment_id}")`).

---

## Step 2: Configure the Webhook (`RAZORPAY_WEBHOOK_SECRET`)

Unlike Stripe, **you generate the Razorpay webhook secret yourself** and paste the same string into both Razorpay Dashboard and GCP Secret Manager.

1. Generate a cryptographically strong 64-character hex secret locally:
   ```bash
   openssl rand -hex 32
   ```
   _(Do not reuse the same secret between `dev` and `prod`.)_
2. In **Razorpay Dashboard** (in the matching Test or Live mode), go to **Account & Settings → Website and app settings → Webhooks**.
3. Click **+ Add New Webhook**.
4. Configure the webhook fields:
   - **Webhook URL:**
     - **Dev:** `https://<dev-api-domain>/api/v1/webhooks/payments/razorpay`
     - **Prod:** `https://<prod-api-domain>/api/v1/webhooks/payments/razorpay`
   - **Secret:** Paste the `openssl rand -hex 32` value you generated in step 1.
   - **Alert Email:** Set your engineering/ops alert email.
   - **Active Events:** Select these events:
     - `payment.captured`
     - `payment.failed`
     - `refund.processed`
     - `payment.dispute.created`
     - `payment.dispute.under_review`
     - `payment.dispute.action_required`
     - `payment.dispute.won`
     - `payment.dispute.lost`
     - `payment.dispute.closed`
       _(Do not rely on `payment.authorized` alone — `RazorpayPaymentHandler` in `src/modules/webhooks/handlers/razorpay-payment.handler.ts` only fulfills captured payments.)_
5. Click **Create Webhook**.
6. Store the exact same secret string as **`RAZORPAY_WEBHOOK_SECRET`** (`razorpay-webhook-secret` in GCP Secret Manager).

> `RazorpayWebhookGuard` (`src/modules/webhooks/guards/razorpay-webhook.guard.ts`) verifies the `X-Razorpay-Signature` header (hex-encoded HMAC-SHA256 over the raw request body bytes) using `crypto.timingSafeEqual`.

---

## Step 3: Upload Secrets, Apply Terraform & Enable Route

1. Ensure the secrets exist in GCP Secret Manager (`bash scripts/setup/setup-secrets.sh --env=<dev|prod>`).
2. Upload values for `razorpay-key-id`, `razorpay-key-secret`, and `razorpay-webhook-secret` in Secret Manager.
3. Run Terraform so `backend-service` and `maintenance-runner` receive `roles/secretmanager.secretAccessor`:
   ```bash
   pnpm run terraform:apply:dev   # or terraform:apply:prod
   ```
4. Verify or configure the Razorpay route in the Admin Portal (`POST /api/v1/admin/payments/routes` with `"gateway": "RAZORPAY"`).
