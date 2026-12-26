# Utility Scripts (`scripts/utils/`)

Standalone developer and cryptographic helper scripts.

---

## Files

| File                                                               | Purpose                                                                                 |
| :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| [`export-supabase-public-key.ts`](./export-supabase-public-key.ts) | Converts a PEM ES256 private key (`SUPABASE_JWT_PRIVATE_KEY`) to JWK for Supabase       |
| [`publish-legal-doc.mjs`](./publish-legal-doc.mjs)                 | Hashes canonical legal snapshots (SHA-256), uploads to GCS, and publishes via Admin API |
| [`verify-skills-lock.mjs`](./verify-skills-lock.mjs)               | Validates `.agents/skills/` contents against `computedHash` in `skills-lock.json` (CI)  |

---

## `export-supabase-public-key.ts`

Converts the backend's ECDSA (`ES256`) PEM private key (`SUPABASE_JWT_PRIVATE_KEY`) into JSON Web Key (`JWK`) format so it can be imported into **Supabase Dashboard → Settings → JWT Keys** as a standby signing key during asymmetric JWT setup or key rotation (see [Supabase Asymmetric JWT Setup](../../docs/docs/supabase-jwt-setup.md)).

### Usage

```bash
# Load from local .env
node --env-file=.env -r ts-node/register scripts/utils/export-supabase-public-key.ts

# Or pass the PEM key inline
SUPABASE_JWT_PRIVATE_KEY="-----BEGIN EC PRIVATE KEY-----..." npx ts-node scripts/utils/export-supabase-public-key.ts
```

After running, paste the printed JWK JSON into Supabase's **"Import an existing private key"** standby key flow, promote it to active, and update `SUPABASE_JWT_KEY_ID` with the generated Key ID (`kid`).

---

## `publish-legal-doc.mjs`

Computes the SHA-256 `contentHash` of a canonical legal snapshot file (`.pdf`, `.html`, `.md`, `.txt`), optionally uploads it write-once (`ifGenerationMatch: 0`) to the GCS legal archive bucket, prints the `CreateLegalDocumentVersionRequestDto` JSON (and optional `prisma/seed.ts` snippet), and optionally calls `POST /api/v1/legal/admin/versions`.

### Usage

```bash
# 1. Pre-production: hash + upload v1.0.0 snapshot and print a prisma/seed.ts snippet
node scripts/utils/publish-legal-doc.mjs \
  --type TERMS_OF_SERVICE \
  --version 1.0.0 \
  --file ./terms-v1.0.0.pdf \
  --bucket breathaway-legal-archive \
  --upload \
  --seed-snippet

# 2. Post-launch: hash, upload, and publish a new version requiring user re-acceptance
ADMIN_OIDC_TOKEN="<google-oidc-id-token>" node scripts/utils/publish-legal-doc.mjs \
  --type PRIVACY_POLICY \
  --version 1.1.0 \
  --file ./privacy-v1.1.0.pdf \
  --bucket breathaway-legal-archive \
  --summary "Updated data retention and analytics disclosures." \
  --requires-reacceptance \
  --upload \
  --publish \
  --api-url https://api.breathaway.app
```

Run `node scripts/utils/publish-legal-doc.mjs --help` for all flags (including `--dry-run`).
