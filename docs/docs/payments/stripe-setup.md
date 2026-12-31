---
sidebar_position: 2
---

# Stripe Setup Guide (Dev & Prod)

BreathAway integrates **Stripe** via the official `stripe` Node.js SDK using **Checkout Sessions in embedded mode (`ui_mode: 'embedded_page'`)**, supporting both **India (`INR`)** and **international (`USD`, `EUR`, `GBP`, etc.)** payments.

---

## Prerequisites & Compliance (India + International)

1. **Account Mode Toggle:**
   - For **Dev**, switch the top-right toggle in the Stripe Dashboard to **Test mode** (Sandbox).
   - For **Prod**, switch to **Live mode** (requires an activated Stripe business account).
2. **RBI Export Compliance (Stripe India accounts):**
   - Your Stripe India account must be a registered business (Sole Proprietorship, LLP, or Private Limited) with **International / Export payments** enabled in **Settings → Business settings**.
   - An Importer-Exporter Code (**IEC**) is required only if you sell physical goods or accept international American Express cards.
   - `StripeGateway` (`src/modules/payments/gateways/stripe/stripe.gateway.ts`) automatically sets `billing_address_collection: 'required'` and populates `payment_intent_data.description` so Stripe Embedded Checkout collects the buyer's name and billing address required by RBI export regulations.

---

## Step 1: Get the Publishable Key (`STRIPE_PUBLISHABLE_KEY`)

1. Open **Stripe Dashboard → Developers → API keys**.
2. Locate the **Standard keys** section.
3. Copy the **Publishable key**:
   - Dev (Test mode): starts with `pk_test_...`
   - Prod (Live mode): starts with `pk_live_...`
4. Store this value as `STRIPE_PUBLISHABLE_KEY` (`stripe-publishable-key` in GCP Secret Manager).

> The Publishable Key is browser-safe and returned to the frontend in `POST /api/v1/payments/orders` as `action.keyId` to initialize `@stripe/stripe-js` Embedded Checkout.

---

## Step 2: Create a Restricted API Key (`STRIPE_SECRET_KEY`)

Do **not** use a full-access `sk_live_...` key in production if avoidable. Create a least-privilege **Restricted key** (`rk_test_...` / `rk_live_...`):

1. Go to **Stripe Dashboard → Developers → API keys**.
2. Under **Restricted keys**, click **+ Create restricted key**.
3. Choose **Building your own integration** (or **Create a key manually**).
4. Name the key clearly:
   - Dev: `BreathAway Backend - Dev`
   - Prod: `BreathAway Backend - Prod`
5. Leave all ~150+ permissions set to **None**, and enable **only these 7 permissions**:

| Resource              | Permission | Why `StripeGateway` needs it                                                                                    |
| :-------------------- | :--------- | :-------------------------------------------------------------------------------------------------------------- |
| **Checkout Sessions** | **Write**  | Calls `checkout.sessions.create` and `checkout.sessions.retrieve` (Write includes Read).                        |
| **Customers**         | **Write**  | Allows `customer_email` and India export billing/customer record handling.                                      |
| **PaymentIntents**    | **Write**  | Required because `checkout.sessions.create` passes `payment_intent_data` (`description` & `metadata`).          |
| **Prices**            | **Read**   | Covers inline `price_data` evaluation inside `line_items`.                                                      |
| **Products**          | **Read**   | Covers inline `product_data` (`name`, `description`) inside `price_data`.                                       |
| **Charges**           | **Read**   | Calls `charges.retrieve` to resolve `payment_intent` when `charge.dispute.*` omits it.                          |
| **Refunds**           | **Read**   | Calls `refunds.list` to paginate all succeeded refunds when `charge.refunded` returns `refunds.has_more: true`. |

> **Note:** You do **not** need **Webhook Endpoints** permission on the API key, and you can leave Payouts, Transfers, and Balance as **None** (and keep Refunds **Read-only** — BreathAway never initiates refunds from the backend). You can edit these permissions anytime in the Dashboard without rotating the key.

6. Click **Create key**, copy the generated `rk_test_...` / `rk_live_...` token immediately, and store it as `STRIPE_SECRET_KEY` (`stripe-secret-key` in GCP Secret Manager).

---

## Step 3: Create the Webhook Destination (`STRIPE_WEBHOOK_SECRET`)

:::warning Do Not Self-Generate `STRIPE_WEBHOOK_SECRET`
Unlike Razorpay, **Stripe generates and owns its webhook signing secret (`whsec_...`)**. Never generate this value with `openssl rand`; Stripe signs requests using the secret assigned to each destination, so a self-generated secret will fail signature verification with `401 Unauthorized`.
:::

### For Dev & Prod (Cloud Run)

1. Go to **Stripe Dashboard → Developers → Webhooks** (or **Workbench → Webhooks**).
2. Click **+ Add destination** (or **+ Add endpoint**).
3. Configure the **Event destination** settings exactly as follows:
   - **Event destination scope:** **Your account** _(not Connected accounts)_.
   - **Payload style:** **Snapshot** _(not Thin — `StripePaymentHandler` in `src/modules/webhooks/handlers/stripe-payment.handler.ts` reads `data.object` directly from the webhook body)_.
   - **API version:** **`2026-12-16.endive`** _(or **Latest API version**, matching the `apiVersion` pinned in `StripeGateway`)_.
4. Enter the **Endpoint URL**:
   - **Dev:** `https://<dev-api-domain>/api/v1/webhooks/payments/stripe`
   - **Prod:** `https://<prod-api-domain>/api/v1/webhooks/payments/stripe`
5. Set a **Destination name** (for Dashboard clarity only):
   - **Dev:** `BreathAway Backend - Dev`
   - **Prod:** `BreathAway Backend - Prod`
6. Select these **10 events**:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `charge.refunded`
   - `charge.dispute.created`
   - `charge.dispute.updated`
   - `charge.dispute.closed`
   - `charge.dispute.funds_withdrawn`
   - `charge.dispute.funds_reinstated`
7. Save the destination, click **Reveal** under **Signing secret** (`whsec_...`), and store it as `STRIPE_WEBHOOK_SECRET` (`stripe-webhook-secret` in GCP Secret Manager).

### For Local Development (`localhost:3000`)

Use the Stripe CLI instead of creating a Dashboard destination pointing to localhost:

```bash
stripe listen --forward-to localhost:3000/api/v1/webhooks/payments/stripe
```

Copy the `whsec_...` printed by `stripe listen` into your local `.env.development` as `STRIPE_WEBHOOK_SECRET`.

---

## Step 4: Upload Secrets, Apply Terraform & Enable Route

1. Ensure the 3 secrets exist in GCP Secret Manager (`bash scripts/setup/setup-secrets.sh --env=<dev|prod>`).
2. Add the 3 secret values (`stripe-publishable-key`, `stripe-secret-key`, `stripe-webhook-secret`) to Secret Manager.
3. Run Terraform so `backend-service` and `maintenance-runner` receive `roles/secretmanager.secretAccessor`:
   ```bash
   pnpm run terraform:apply:dev   # or terraform:apply:prod
   ```
4. Deploy the backend and create/enable the Stripe route via the Admin Portal:
   ```http
   POST /api/v1/admin/payments/routes
   {
     "countryCode": "US",
     "gateway": "STRIPE",
     "priority": 1,
     "enabled": true
   }
   ```
   Repeat for `"countryCode": "IN"` (or any target country) to switch or prioritize Stripe at runtime.
