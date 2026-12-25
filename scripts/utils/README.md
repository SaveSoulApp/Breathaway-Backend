# Utility Scripts (`scripts/utils/`)

Standalone developer and cryptographic helper scripts.

---

## Files

| File                                                               | Purpose                                                                                |
| :----------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| [`export-supabase-public-key.ts`](./export-supabase-public-key.ts) | Converts a PEM ES256 private key (`SUPABASE_JWT_PRIVATE_KEY`) to JWK for Supabase      |
| [`verify-skills-lock.mjs`](./verify-skills-lock.mjs)               | Validates `.agents/skills/` contents against `computedHash` in `skills-lock.json` (CI) |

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
