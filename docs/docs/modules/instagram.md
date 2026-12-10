---
sidebar_position: 12
---

# Instagram Module

The `InstagramModule` manages OAuth integrations, profile syncing, and direct messaging with the Instagram Graph API.

---

## 📋 Purpose & Responsibilities

- **Instagram OAuth**: Authenticates users against the Instagram Graph API and manages access tokens.
- **Media Fetching**: Retrieves a user's recent posts/images to populate profile pictures or media grids within the BreathAway app.
- **Direct Messaging**: Dispatches automated direct messages to users via the Meta Graph API (`https://graph.facebook.com/{version}/{accountId}/messages`) within Meta's active 24-hour messaging window.
- **Credential Storage**: Reads the unified Facebook/Instagram System User access token stored in GCP Secret Manager (`access-token-instagram`).

---

## 🧠 Business Logic & Core Concepts

### 1. Direct Messaging via Meta Graph API (`sendDirectMessage`)

The service provides programmatic messaging capabilities using Meta's Direct Messaging endpoint (`POST https://graph.facebook.com/{version}/{accountId}/messages`):

- **Active 24-Hour Window**: Messages can be sent to users who have initiated a conversation with BreathAway's Instagram business account within the last 24 hours (e.g. sending an OTP for identity verification).
- **Configurable API Versioning & Account ID**: Defaults to Graph API version `v24.0` (`INSTAGRAM_GRAPH_API_VERSION`) and targets `INSTAGRAM_ACCOUNT_ID` (defaulting to `me`).
- **Credential Resolution**: Resolves the system access token from GCP Secret Manager (`access-token-instagram`), with graceful fallback to `ConfigService` (`INSTAGRAM_ACCESS_TOKEN`).
- **Defensive Message Truncation**: Meta enforces a strict 1,000-character limit on message text. To prevent HTTP 400 errors (`OAuthException: (#100) Param text exceeds maximum character length`), `sendDirectMessage` defensively truncates any input exceeding 1,000 characters to 997 characters plus an ellipsis (`...`).

### 2. User Token Refresh & Deprecated System Rotation

- **`refreshAccessToken(token)`**: Calls the Graph API to refresh a caller-supplied user access token and returns it directly without mutating system secrets.
- **`refreshSystemAccessToken()` (Deprecated)**: Marked `@deprecated` because the unified Facebook/Instagram System User access token no longer expires. The scheduled Cloud Scheduler cron job (`rotate-instagram-token-job`) has been removed, and `POST /api/v1/internal/jobs/rotate-instagram-token` now returns `410 Gone`.

---

## 🛠 File & Class Definitions

### Controller

- **[InstagramController](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/instagram/instagram.controller.ts)**: Exposes internal administrative endpoints for token refresh operations (`/api/v1/instagram/refresh-token` and `/api/v1/instagram/refresh-env-token`), protected by `AdminOidcAuthGuard` (`@SkipClientIdentity()`, `@ApiBearerAuth('gcp-oidc')`).
  - Route Prefix: `/api/v1/instagram`

### Service

- **[InstagramService](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/instagram/instagram.service.ts)**: Handles HTTP requests to the Instagram Graph API, exchanges authorization codes for access tokens, rotates credentials, and sends direct messages.

### DTOs

- **[SendInstagramMessageRequestDto](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/instagram/dto/request/send-instagram-message.request.dto.ts)**: Validates outbound message payloads with `@IsNotEmpty()`, `@IsString()`, and `@MaxLength(1000)`.
- **[SendInstagramMessageResponseDto](file:///Users/mohitmalpani/Business/BreathAway/Backend/breathaway/src/modules/instagram/dto/response/send-instagram-message.response.dto.ts)**: Standardized response envelope containing `recipientId` and `messageId` returned by Meta.
