---
sidebar_position: 1
---

# API Overview

This section covers the communication protocols, base paths, and documentation endpoints for the BreathAway REST APIs.

---

## 🚦 Versioning

The API uses **URI Versioning** to ensure backward compatibility. Every endpoint path is prefixed with the version identifier:

```
https://<host>/api/v1/
```

For example:

- Get User Profile: `/api/v1/profiles/me`
- Create Like: `/api/v1/likes`

_The default version is set to `1`. Version prefixes are configured globally during bootstrap in `src/main.ts` using `app.enableVersioning()`._

---

## 📖 Swagger / OpenAPI Documentation

BreathAway has split OpenAPI configurations to keep documentation lean and tailored to different clients:

### 1. Public API Docs (Mobile & Frontend)

- **Scope**: Contains modules that serve the customer-facing mobile application (e.g. Auth, Profiles, Preferences, Likes, Matches, Chats, Credits).
- **Swagger UI Path**: `/api/public`
- **ReDoc UI Path**: `/api/public/redoc`
- **JSON Specification**: `/api/public-json`

### 2. Admin API Docs (Internal Dashboards)

- **Scope**: Contains modules for administration and third-party webhooks (e.g. Admin, Maintenance, IdentityWorkflows, PubSub, Instagram, Webhooks).
- **Swagger UI Path**: `/api/admin`
- **ReDoc UI Path**: `/api/admin/redoc`
- **JSON Specification**: `/api/admin-json`

---

## 🔒 Accessing Swagger in Local & Non-Production Environments

Swagger, ReDoc, and the static `/docs` bundle are **disabled by default (`SWAGGER_ENABLED=false`)** and are **hard-blocked in production** (`NODE_ENV === 'production'` or `DEPLOYMENT_ENV === 'production'`) by `setupSwagger()` in `src/config/swagger.config.ts`.

To view the Swagger documents locally:

1. Ensure the application is started: `pnpm run start:dev`
2. Enable Swagger explicitly in your `.env` file alongside Basic Auth credentials:
   ```env
   SWAGGER_ENABLED=true
   SWAGGER_USERNAME=<local-username>
   SWAGGER_PASSWORD=<local-password>
   ```
3. Open your browser and visit:
   - **Public APIs**:
     - Swagger UI: [http://localhost:3000/api/public](http://localhost:3000/api/public)
     - ReDoc UI: [http://localhost:3000/api/public/redoc](http://localhost:3000/api/public/redoc)
   - **Admin APIs**:
     - Swagger UI: [http://localhost:3000/api/admin](http://localhost:3000/api/admin)
     - ReDoc UI: [http://localhost:3000/api/admin/redoc](http://localhost:3000/api/admin/redoc)

> [!NOTE]
> Whenever `SWAGGER_ENABLED=true` (local or staging/dev), all documentation routes (`/api/public`, `/api/admin`, `/docs`, and OpenAPI JSON/YAML specs) are gated by HTTP Basic Auth (`applySwaggerBasicAuth()` using `crypto.timingSafeEqual`). Path matching (`isDocumentationPath()` in `src/config/swagger.constants.ts`) normalizes percent-encoding, repeated slashes, trailing slashes, and case to prevent auth bypasses.
