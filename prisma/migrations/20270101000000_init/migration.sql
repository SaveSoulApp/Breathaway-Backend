-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "IdentityType" AS ENUM ('PHONE', 'EMAIL', 'INSTAGRAM', 'LINKEDIN', 'TWITTER', 'OTHER');

-- CreateEnum
CREATE TYPE "AuthCredentialType" AS ENUM ('PHONE', 'EMAIL');

-- CreateEnum
CREATE TYPE "IntentType" AS ENUM ('RELATIONSHIP', 'CASUAL', 'OPEN');

-- CreateEnum
CREATE TYPE "LikeStatus" AS ENUM ('PENDING', 'MATCHED', 'VOIDED', 'WITHDRAWN', 'DELETED');

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('ACTIVE', 'UNMATCHED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "CreditTransactionType" AS ENUM ('CREDIT', 'DEBIT');

-- CreateEnum
CREATE TYPE "CreditSource" AS ENUM ('PURCHASE', 'BONUS', 'REFERRAL', 'LIKE_USAGE', 'ADMIN', 'EXPIRED', 'SUBSCRIPTION', 'REFUND', 'CHARGEBACK', 'DISPUTE_REVERSAL');

-- CreateEnum
CREATE TYPE "DevicePlatform" AS ENUM ('ANDROID', 'IOS', 'WEB');

-- CreateEnum
CREATE TYPE "GenderType" AS ENUM ('MALE', 'FEMALE', 'NONBINARY', 'OTHER');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'BANNED');

-- CreateEnum
CREATE TYPE "UserReportReason" AS ENUM ('HARASSMENT', 'SPAM', 'INAPPROPRIATE_CONTENT', 'IMPERSONATION', 'SCAM_OR_FRAUD', 'UNDERAGE', 'OTHER');

-- CreateEnum
CREATE TYPE "UserReportStatus" AS ENUM ('PENDING', 'UNDER_REVIEW', 'RESOLVED_ACTION_TAKEN', 'DISMISSED');

-- CreateEnum
CREATE TYPE "ConsentChannel" AS ENUM ('PUSH', 'EMAIL', 'SMS', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "ConsentSource" AS ENUM ('SIGNUP', 'USER_TOGGLE', 'UNSUBSCRIBE_LINK', 'ADMIN_OVERRIDE');

-- CreateEnum
CREATE TYPE "LegalDocumentType" AS ENUM ('TERMS_OF_SERVICE', 'PRIVACY_POLICY', 'CANCELLATION_POLICY');

-- CreateEnum
CREATE TYPE "LegalConsentContext" AS ENUM ('SIGNUP', 'SIGNIN_REACCEPTANCE', 'IN_APP_REACCEPTANCE');

-- CreateEnum
CREATE TYPE "PaymentGateway" AS ENUM ('REVENUECAT', 'RAZORPAY', 'CASHFREE', 'EASEBUZZ', 'DECENTRO', 'STRIPE');

-- CreateEnum
CREATE TYPE "TransactionChannel" AS ENUM ('IOS', 'ANDROID', 'WEB');

-- CreateEnum
CREATE TYPE "TransactionType" AS ENUM ('PURCHASE', 'REFUND', 'CHARGEBACK');

-- CreateEnum
CREATE TYPE "TransactionStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'REFUNDED', 'DISPUTED', 'CHARGED_BACK');

-- CreateEnum
CREATE TYPE "TransactionEnvironment" AS ENUM ('SANDBOX', 'PRODUCTION');

-- CreateEnum
CREATE TYPE "PaymentOrderStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'EXPIRED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED', 'CHARGED_BACK');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'WON', 'LOST', 'CLOSED');

-- CreateEnum
CREATE TYPE "DisputeType" AS ENUM ('INQUIRY', 'CHARGEBACK', 'PRE_ARBITRATION', 'ARBITRATION');

-- CreateEnum
CREATE TYPE "PaymentRefundType" AS ENUM ('MERCHANT_INITIATED', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "PaymentEventActorType" AS ENUM ('WEBHOOK', 'SYSTEM', 'ADMIN');

-- CreateEnum
CREATE TYPE "PaymentResolutionSource" AS ENUM ('WEBHOOK', 'ADMIN');

-- CreateEnum
CREATE TYPE "PaymentOrderEventType" AS ENUM ('ORDER_CREATED', 'PAYMENT_CAPTURED', 'PAYMENT_FAILED', 'PAYMENT_EXPIRED', 'REFUND_PROCESSED', 'INQUIRY_OPENED', 'INQUIRY_CLOSED', 'DISPUTE_OPENED', 'DISPUTE_UPDATED', 'CREDITS_REVOKED', 'LIKES_VOIDED', 'LIKES_RESTORED', 'ACCOUNT_SUSPENDED', 'DISPUTE_WON', 'DISPUTE_LOST', 'CREDITS_RESTORED', 'CREDITS_ADJUSTED', 'ACCOUNT_RESTORED', 'ADMIN_HOLD_LIFTED', 'ADMIN_DISPUTE_RESOLVED');

-- CreateEnum
CREATE TYPE "SubscriptionPlanStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'CANCELLED', 'GRACE_PERIOD', 'REVOKED', 'PAUSED');

-- CreateEnum
CREATE TYPE "StorePlatform" AS ENUM ('APPLE', 'GOOGLE');

-- CreateEnum
CREATE TYPE "CurrencyCode" AS ENUM ('INR', 'USD', 'SGD', 'AED', 'GBP', 'EUR', 'AUD');

-- CreateEnum
CREATE TYPE "SubscriptionEventType" AS ENUM ('INITIAL_PURCHASE', 'RENEWAL', 'CANCELLATION', 'GRACE_PERIOD_ENTERED', 'BILLING_RECOVERY', 'REVOCATION', 'REFUND', 'PRICE_CHANGE_CONFIRMED', 'EXPIRY');

-- CreateEnum
CREATE TYPE "SubscriptionPriceChangeType" AS ENUM ('INITIAL_PRICE', 'BASE_PRICE_INCREASE', 'BASE_PRICE_DECREASE', 'PROMO_SCHEDULED', 'PROMO_ENDED', 'PROMO_UPDATED', 'PRICE_UPDATED', 'PRICE_DELETED');

-- CreateEnum
CREATE TYPE "DsarExportStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "WhatsAppDeliveryStatus" AS ENUM ('AWAITING_STATUS', 'PENDING_RETRY', 'PROCESSING', 'EXHAUSTED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "countryCode" CHAR(2),
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "suspendedUntil" TIMESTAMPTZ,
    "bannedAt" TIMESTAMPTZ,
    "statusReason" VARCHAR(512),
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT,
    "dateOfBirth" TIMESTAMPTZ,
    "gender" "GenderType",
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "UserProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthCredential" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "AuthCredentialType" NOT NULL,
    "valueHash" BYTEA NOT NULL,
    "valueMasked" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "identityId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "AuthCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Identity" (
    "id" TEXT NOT NULL,
    "type" "IdentityType" NOT NULL,
    "publicValueHash" BYTEA NOT NULL,
    "publicValueCiphertext" BYTEA NOT NULL,
    "publicValueIv" BYTEA NOT NULL,
    "publicValueTag" BYTEA NOT NULL,
    "publicValueWrappedKey" BYTEA NOT NULL,
    "publicValueKeyId" TEXT NOT NULL,
    "publicValueMasked" TEXT,
    "platformIdHash" BYTEA,
    "platformIdCiphertext" BYTEA,
    "platformIdIv" BYTEA,
    "platformIdTag" BYTEA,
    "platformIdWrappedKey" BYTEA,
    "platformIdKeyId" TEXT,
    "userId" TEXT,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "Identity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Like" (
    "id" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "targetIdentityId" TEXT NOT NULL,
    "intent" "IntentType" NOT NULL,
    "status" "LikeStatus" NOT NULL DEFAULT 'PENDING',
    "label" TEXT,
    "notifyRecipientAnonymously" BOOLEAN NOT NULL DEFAULT true,
    "senderHintIdentityId" TEXT,
    "senderMaskedHint" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "Like_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Match" (
    "id" TEXT NOT NULL,
    "userOneId" TEXT NOT NULL,
    "userTwoId" TEXT NOT NULL,
    "likeOneId" TEXT NOT NULL,
    "likeTwoId" TEXT NOT NULL,
    "intentOne" "IntentType" NOT NULL,
    "intentTwo" "IntentType" NOT NULL,
    "userOneAcknowledgedAt" TIMESTAMPTZ,
    "userTwoAcknowledgedAt" TIMESTAMPTZ,
    "status" "MatchStatus" NOT NULL DEFAULT 'ACTIVE',
    "matchedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "Match_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Block" (
    "id" TEXT NOT NULL,
    "blockerUserId" TEXT NOT NULL,
    "blockedUserId" TEXT,
    "blockedPhoneHash" BYTEA,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMPTZ,

    CONSTRAINT "Block_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "deviceId" TEXT,
    "appVersion" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "jti" TEXT NOT NULL,
    "tokenHash" BYTEA NOT NULL,
    "familyId" TEXT NOT NULL,
    "deviceId" TEXT,
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "revokedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "UserSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditLedger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "transactionType" "CreditTransactionType" NOT NULL,
    "amount" INTEGER NOT NULL,
    "source" "CreditSource" NOT NULL,
    "referenceId" TEXT,
    "expiresAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationPreference" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pushEnabled" BOOLEAN NOT NULL DEFAULT true,
    "whatsappEnabled" BOOLEAN NOT NULL DEFAULT true,
    "smsEnabled" BOOLEAN NOT NULL DEFAULT true,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsentLedger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" "ConsentChannel" NOT NULL,
    "consentGranted" BOOLEAN NOT NULL,
    "source" "ConsentSource" NOT NULL DEFAULT 'USER_TOGGLE',
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsentLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LegalDocumentVersion" (
    "id" TEXT NOT NULL,
    "type" "LegalDocumentType" NOT NULL,
    "version" VARCHAR(32) NOT NULL,
    "title" VARCHAR(128) NOT NULL,
    "documentUrl" VARCHAR(512) NOT NULL,
    "contentHash" VARCHAR(64) NOT NULL,
    "snapshotStoragePath" VARCHAR(512),
    "requiresReacceptance" BOOLEAN NOT NULL DEFAULT false,
    "changeSummary" TEXT,
    "publishedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveAt" TIMESTAMPTZ NOT NULL,
    "supersededAt" TIMESTAMPTZ,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "LegalDocumentVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserLegalConsent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "documentVersionId" TEXT NOT NULL,
    "documentType" "LegalDocumentType" NOT NULL,
    "version" VARCHAR(32) NOT NULL,
    "context" "LegalConsentContext" NOT NULL DEFAULT 'SIGNUP',
    "platform" "DevicePlatform" NOT NULL DEFAULT 'WEB',
    "ipAddress" VARCHAR(45),
    "userAgent" TEXT,
    "acceptedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserLegalConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Transaction" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "userPhoneHash" BYTEA,
    "gateway" "PaymentGateway" NOT NULL,
    "gatewayTransactionId" TEXT NOT NULL,
    "gatewayEventId" TEXT,
    "gatewayUserId" TEXT,
    "type" "TransactionType" NOT NULL DEFAULT 'PURCHASE',
    "status" "TransactionStatus" NOT NULL DEFAULT 'COMPLETED',
    "environment" "TransactionEnvironment" NOT NULL,
    "channel" "TransactionChannel",
    "productId" TEXT NOT NULL,
    "creditsGranted" INTEGER,
    "amount" DECIMAL(14,3),
    "currency" CHAR(3),
    "countryCode" CHAR(2),
    "occurredAt" TIMESTAMPTZ NOT NULL,
    "rawPayload" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "Transaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentOrder" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "userPhoneHash" BYTEA,
    "planId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "originalAmount" INTEGER,
    "discountAmount" INTEGER DEFAULT 0,
    "currency" CHAR(3) NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "gateway" "PaymentGateway" NOT NULL,
    "status" "PaymentOrderStatus" NOT NULL DEFAULT 'PENDING',
    "gatewayOrderId" TEXT NOT NULL,
    "transactionId" TEXT,
    "gatewayCreatedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "PaymentOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentRefund" (
    "id" TEXT NOT NULL,
    "paymentOrderId" TEXT NOT NULL,
    "userId" TEXT,
    "refundTransactionId" TEXT NOT NULL,
    "gateway" "PaymentGateway" NOT NULL,
    "gatewayRefundId" TEXT NOT NULL,
    "refundType" "PaymentRefundType" NOT NULL DEFAULT 'MERCHANT_INITIATED',
    "gatewayStatus" VARCHAR(64),
    "acquirerRef" VARCHAR(128),
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "creditsRevoked" INTEGER NOT NULL DEFAULT 0,
    "reason" VARCHAR(255),
    "occurredAt" TIMESTAMPTZ NOT NULL,
    "rawPayload" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentRefund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentDispute" (
    "id" TEXT NOT NULL,
    "paymentOrderId" TEXT NOT NULL,
    "userId" TEXT,
    "chargebackTransactionId" TEXT,
    "gateway" "PaymentGateway" NOT NULL,
    "gatewayDisputeId" TEXT NOT NULL,
    "disputeType" "DisputeType" NOT NULL DEFAULT 'CHARGEBACK',
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "gatewayStatus" VARCHAR(64),
    "paymentMethod" VARCHAR(32),
    "amount" INTEGER NOT NULL,
    "feeAmount" INTEGER,
    "currency" CHAR(3) NOT NULL,
    "reason" VARCHAR(255),
    "creditsRequested" INTEGER NOT NULL DEFAULT 0,
    "creditsRevoked" INTEGER NOT NULL DEFAULT 0,
    "likesVoidedCount" INTEGER NOT NULL DEFAULT 0,
    "voidedLikeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "voidedMatchIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "voidedLikeSnapshots" JSONB,
    "accountHeld" BOOLEAN NOT NULL DEFAULT false,
    "openedAt" TIMESTAMPTZ NOT NULL,
    "respondBy" TIMESTAMPTZ,
    "closedAt" TIMESTAMPTZ,
    "resolutionSource" "PaymentResolutionSource",
    "resolvedBy" VARCHAR(128),
    "rawPayload" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "PaymentDispute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentOrderEvent" (
    "id" TEXT NOT NULL,
    "paymentOrderId" TEXT NOT NULL,
    "transactionId" TEXT,
    "refundId" TEXT,
    "disputeId" TEXT,
    "eventType" "PaymentOrderEventType" NOT NULL,
    "actorType" "PaymentEventActorType" NOT NULL DEFAULT 'SYSTEM',
    "actorId" VARCHAR(128),
    "previousStatus" "PaymentOrderStatus",
    "newStatus" "PaymentOrderStatus",
    "gatewayEventId" VARCHAR(128),
    "amount" INTEGER,
    "creditsDelta" INTEGER,
    "metadata" JSONB,
    "occurredAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentOrderEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentGatewayRoute" (
    "id" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "gateway" "PaymentGateway" NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "minAmount" INTEGER,
    "maxAmount" INTEGER,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "PaymentGatewayRoute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionPlan" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "slug" TEXT NOT NULL,
    "appleProductId" TEXT,
    "googleProductId" TEXT,
    "creditsGranted" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "trialDurationDays" INTEGER NOT NULL DEFAULT 0,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "status" "SubscriptionPlanStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionPlanPrice" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "currencyCode" "CurrencyCode" NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "originalPrice" DECIMAL(10,2) NOT NULL,
    "discountedPrice" DECIMAL(10,2),
    "discountStartsAt" TIMESTAMPTZ,
    "discountEndsAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "SubscriptionPlanPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionPlanPriceHistory" (
    "id" TEXT NOT NULL,
    "priceId" TEXT,
    "planId" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "currencyCode" "CurrencyCode" NOT NULL,
    "originalPrice" DECIMAL(10,2) NOT NULL,
    "discountedPrice" DECIMAL(10,2),
    "discountStartsAt" TIMESTAMPTZ,
    "discountEndsAt" TIMESTAMPTZ,
    "effectiveFrom" TIMESTAMPTZ NOT NULL,
    "effectiveTo" TIMESTAMPTZ,
    "changeType" "SubscriptionPriceChangeType" NOT NULL,
    "changedByUserId" TEXT NOT NULL,
    "changeReason" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionPlanPriceHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserSubscription" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
    "storePlatform" "StorePlatform" NOT NULL,
    "storeTransactionId" TEXT,
    "storeProductId" TEXT,
    "currentPeriodStart" TIMESTAMPTZ NOT NULL,
    "currentPeriodEnd" TIMESTAMPTZ NOT NULL,
    "trialEnd" TIMESTAMPTZ,
    "autoRenewing" BOOLEAN NOT NULL DEFAULT false,
    "cancelledAt" TIMESTAMPTZ,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "currencyCode" "CurrencyCode",
    "pricePaid" DECIMAL(10,2),
    "countryCode" CHAR(2),
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "UserSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionEvent" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "eventType" "SubscriptionEventType" NOT NULL,
    "storePlatform" "StorePlatform" NOT NULL,
    "storeEventId" TEXT,
    "rawPayload" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatRoom" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userOneId" TEXT NOT NULL,
    "userTwoId" TEXT NOT NULL,
    "wrappedRoomKey" TEXT NOT NULL,
    "roomKeyId" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "roomId" UUID NOT NULL,
    "senderId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMPTZ,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "category" VARCHAR(32) NOT NULL,
    "priority" VARCHAR(16) NOT NULL DEFAULT 'NORMAL',
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "action" TEXT,
    "link" TEXT,
    "data" JSONB,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "readAt" TIMESTAMPTZ,
    "isDismissed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DsarExport" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "DsarExportStatus" NOT NULL DEFAULT 'PENDING',
    "storagePath" TEXT,
    "fileSizeBytes" BIGINT,
    "checksumSha256" TEXT,
    "errorMessage" TEXT,
    "requestedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ,
    "expiresAt" TIMESTAMPTZ,

    CONSTRAINT "DsarExport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppDeliveryTracker" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "recipientPhoneEncrypted" TEXT NOT NULL,
    "recipientPhoneHash" BYTEA NOT NULL,
    "notificationType" VARCHAR(64) NOT NULL,
    "template" VARCHAR(128) NOT NULL,
    "language" VARCHAR(16) NOT NULL DEFAULT 'en',
    "paramsEncrypted" TEXT,
    "dedupKey" VARCHAR(255),
    "referenceType" VARCHAR(32),
    "referenceId" VARCHAR(64),
    "status" "WhatsAppDeliveryStatus" NOT NULL DEFAULT 'AWAITING_STATUS',
    "providerMessageId" VARCHAR(255),
    "lastSentAt" TIMESTAMPTZ,
    "statusCheckCount" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "transientRetryUsed" BOOLEAN NOT NULL DEFAULT false,
    "nextActionAt" TIMESTAMPTZ NOT NULL,
    "lockedAt" TIMESTAMPTZ,
    "lastErrorCode" VARCHAR(64),
    "lastErrorMessage" VARCHAR(512),
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "WhatsAppDeliveryTracker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminUser" (
    "id" TEXT NOT NULL,
    "adminSub" VARCHAR(64),
    "email" VARCHAR(255) NOT NULL,
    "displayName" VARCHAR(120),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "totpSecretEncrypted" TEXT,
    "totpEnrolledAt" TIMESTAMPTZ,
    "totpLastUsedTimeStep" BIGINT,
    "totpLastUsedAt" TIMESTAMPTZ,
    "totpFailedAttempts" INTEGER NOT NULL DEFAULT 0,
    "totpLockedUntil" TIMESTAMPTZ,
    "addedByEmail" VARCHAR(255),
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "AdminUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminTotpBackupCode" (
    "id" TEXT NOT NULL,
    "adminUserId" TEXT NOT NULL,
    "codeHash" BYTEA NOT NULL,
    "usedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminTotpBackupCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserReport" (
    "id" TEXT NOT NULL,
    "reporterUserId" TEXT NOT NULL,
    "reportedUserId" TEXT NOT NULL,
    "roomId" UUID,
    "messageId" UUID,
    "reason" "UserReportReason" NOT NULL,
    "description" TEXT,
    "status" "UserReportStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedByAdminId" TEXT,
    "reviewNotes" TEXT,
    "reviewedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "UserReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "User_createdAt_idx" ON "User"("createdAt");

-- CreateIndex
CREATE INDEX "User_deletedAt_createdAt_idx" ON "User"("deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "User_countryCode_idx" ON "User"("countryCode");

-- CreateIndex
CREATE INDEX "User_status_idx" ON "User"("status");

-- CreateIndex
CREATE UNIQUE INDEX "UserProfile_userId_key" ON "UserProfile"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "AuthCredential_identityId_key" ON "AuthCredential"("identityId");

-- CreateIndex
CREATE INDEX "AuthCredential_userId_deletedAt_idx" ON "AuthCredential"("userId", "deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthCredential_valueHash_key" ON "AuthCredential"("valueHash") WHERE ("deletedAt" IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "AuthCredential_userId_type_key" ON "AuthCredential"("userId", "type") WHERE ("deletedAt" IS NULL);

-- CreateIndex
CREATE INDEX "Identity_userId_deletedAt_createdAt_idx" ON "Identity"("userId", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Identity_platformIdHash_idx" ON "Identity"("platformIdHash");

-- CreateIndex
CREATE UNIQUE INDEX "Identity_type_publicValueHash_key" ON "Identity"("type", "publicValueHash");

-- CreateIndex
CREATE UNIQUE INDEX "Identity_type_platformIdHash_key" ON "Identity"("type", "platformIdHash");

-- CreateIndex
CREATE INDEX "Like_senderUserId_deletedAt_status_createdAt_idx" ON "Like"("senderUserId", "deletedAt", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Like_targetIdentityId_status_deletedAt_idx" ON "Like"("targetIdentityId", "status", "deletedAt");

-- CreateIndex
CREATE INDEX "Like_deletedAt_createdAt_idx" ON "Like"("deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Like_status_idx" ON "Like"("status");

-- CreateIndex
CREATE INDEX "Like_expiresAt_idx" ON "Like"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Like_senderUserId_targetIdentityId_key" ON "Like"("senderUserId", "targetIdentityId");

-- CreateIndex
CREATE UNIQUE INDEX "Match_likeOneId_key" ON "Match"("likeOneId");

-- CreateIndex
CREATE UNIQUE INDEX "Match_likeTwoId_key" ON "Match"("likeTwoId");

-- CreateIndex
CREATE INDEX "Match_userOneId_deletedAt_status_matchedAt_idx" ON "Match"("userOneId", "deletedAt", "status", "matchedAt" DESC);

-- CreateIndex
CREATE INDEX "Match_userTwoId_deletedAt_status_matchedAt_idx" ON "Match"("userTwoId", "deletedAt", "status", "matchedAt" DESC);

-- CreateIndex
CREATE INDEX "Match_deletedAt_matchedAt_idx" ON "Match"("deletedAt", "matchedAt");

-- CreateIndex
CREATE INDEX "Match_status_idx" ON "Match"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Match_userOneId_userTwoId_key" ON "Match"("userOneId", "userTwoId");

-- CreateIndex
CREATE INDEX "Block_blockerUserId_deletedAt_createdAt_idx" ON "Block"("blockerUserId", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Block_blockerUserId_blockedPhoneHash_deletedAt_idx" ON "Block"("blockerUserId", "blockedPhoneHash", "deletedAt");

-- CreateIndex
CREATE INDEX "Block_blockedPhoneHash_deletedAt_idx" ON "Block"("blockedPhoneHash", "deletedAt");

-- CreateIndex
CREATE INDEX "Block_blockedUserId_deletedAt_idx" ON "Block"("blockedUserId", "deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Block_blockerUserId_blockedUserId_key" ON "Block"("blockerUserId", "blockedUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Device_token_key" ON "Device"("token");

-- CreateIndex
CREATE INDEX "Device_userId_createdAt_idx" ON "Device"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Device_userId_isActive_deviceId_idx" ON "Device"("userId", "isActive", "deviceId");

-- CreateIndex
CREATE INDEX "Device_createdAt_idx" ON "Device"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "UserSession_jti_key" ON "UserSession"("jti");

-- CreateIndex
CREATE UNIQUE INDEX "UserSession_tokenHash_key" ON "UserSession"("tokenHash");

-- CreateIndex
CREATE INDEX "UserSession_familyId_idx" ON "UserSession"("familyId");

-- CreateIndex
CREATE INDEX "UserSession_expiresAt_idx" ON "UserSession"("expiresAt");

-- CreateIndex
CREATE INDEX "UserSession_revokedAt_idx" ON "UserSession"("revokedAt");

-- CreateIndex
CREATE INDEX "UserSession_createdAt_userId_idx" ON "UserSession"("createdAt", "userId");

-- CreateIndex
CREATE INDEX "UserSession_userId_revokedAt_expiresAt_idx" ON "UserSession"("userId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "UserSession_userId_familyId_revokedAt_idx" ON "UserSession"("userId", "familyId", "revokedAt");

-- CreateIndex
CREATE INDEX "CreditLedger_userId_createdAt_idx" ON "CreditLedger"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "CreditLedger_userId_referenceId_idx" ON "CreditLedger"("userId", "referenceId");

-- CreateIndex
CREATE INDEX "CreditLedger_userId_transactionType_expiresAt_idx" ON "CreditLedger"("userId", "transactionType", "expiresAt");

-- CreateIndex
CREATE INDEX "CreditLedger_transactionType_expiresAt_userId_idx" ON "CreditLedger"("transactionType", "expiresAt", "userId");

-- CreateIndex
CREATE INDEX "CreditLedger_expiresAt_idx" ON "CreditLedger"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreditLedger_source_referenceId_key" ON "CreditLedger"("source", "referenceId") WHERE ("source" = 'EXPIRED');

-- CreateIndex
CREATE UNIQUE INDEX "NotificationPreference_userId_key" ON "NotificationPreference"("userId");

-- CreateIndex
CREATE INDEX "ConsentLedger_userId_createdAt_idx" ON "ConsentLedger"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsentLedger_userId_channel_createdAt_idx" ON "ConsentLedger"("userId", "channel", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "LegalDocumentVersion_type_isActive_effectiveAt_idx" ON "LegalDocumentVersion"("type", "isActive", "effectiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "LegalDocumentVersion_type_version_key" ON "LegalDocumentVersion"("type", "version");

-- CreateIndex
CREATE INDEX "UserLegalConsent_userId_acceptedAt_idx" ON "UserLegalConsent"("userId", "acceptedAt" DESC);

-- CreateIndex
CREATE INDEX "UserLegalConsent_userId_documentType_acceptedAt_idx" ON "UserLegalConsent"("userId", "documentType", "acceptedAt" DESC);

-- CreateIndex
CREATE INDEX "UserLegalConsent_documentVersionId_idx" ON "UserLegalConsent"("documentVersionId");

-- CreateIndex
CREATE INDEX "Transaction_userId_occurredAt_idx" ON "Transaction"("userId", "occurredAt" DESC);

-- CreateIndex
CREATE INDEX "Transaction_userPhoneHash_idx" ON "Transaction"("userPhoneHash");

-- CreateIndex
CREATE INDEX "Transaction_gateway_gatewayEventId_idx" ON "Transaction"("gateway", "gatewayEventId");

-- CreateIndex
CREATE INDEX "Transaction_type_status_occurredAt_idx" ON "Transaction"("type", "status", "occurredAt");

-- CreateIndex
CREATE INDEX "Transaction_status_idx" ON "Transaction"("status");

-- CreateIndex
CREATE INDEX "Transaction_occurredAt_idx" ON "Transaction"("occurredAt");

-- CreateIndex
CREATE INDEX "Transaction_channel_idx" ON "Transaction"("channel");

-- CreateIndex
CREATE INDEX "Transaction_channel_occurredAt_idx" ON "Transaction"("channel", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_gateway_gatewayTransactionId_type_key" ON "Transaction"("gateway", "gatewayTransactionId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentOrder_transactionId_key" ON "PaymentOrder"("transactionId");

-- CreateIndex
CREATE INDEX "PaymentOrder_userId_createdAt_idx" ON "PaymentOrder"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "PaymentOrder_userPhoneHash_idx" ON "PaymentOrder"("userPhoneHash");

-- CreateIndex
CREATE INDEX "PaymentOrder_status_idx" ON "PaymentOrder"("status");

-- CreateIndex
CREATE INDEX "PaymentOrder_status_createdAt_idx" ON "PaymentOrder"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentOrder_gateway_gatewayOrderId_key" ON "PaymentOrder"("gateway", "gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentRefund_refundTransactionId_key" ON "PaymentRefund"("refundTransactionId");

-- CreateIndex
CREATE INDEX "PaymentRefund_paymentOrderId_occurredAt_idx" ON "PaymentRefund"("paymentOrderId", "occurredAt");

-- CreateIndex
CREATE INDEX "PaymentRefund_userId_createdAt_idx" ON "PaymentRefund"("userId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentRefund_gateway_gatewayRefundId_key" ON "PaymentRefund"("gateway", "gatewayRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentDispute_chargebackTransactionId_key" ON "PaymentDispute"("chargebackTransactionId");

-- CreateIndex
CREATE INDEX "PaymentDispute_paymentOrderId_openedAt_idx" ON "PaymentDispute"("paymentOrderId", "openedAt");

-- CreateIndex
CREATE INDEX "PaymentDispute_userId_status_idx" ON "PaymentDispute"("userId", "status");

-- CreateIndex
CREATE INDEX "PaymentDispute_status_openedAt_idx" ON "PaymentDispute"("status", "openedAt");

-- CreateIndex
CREATE INDEX "PaymentDispute_status_respondBy_idx" ON "PaymentDispute"("status", "respondBy");

-- CreateIndex
CREATE INDEX "PaymentDispute_openedAt_idx" ON "PaymentDispute"("openedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentDispute_gateway_gatewayDisputeId_key" ON "PaymentDispute"("gateway", "gatewayDisputeId");

-- CreateIndex
CREATE INDEX "PaymentOrderEvent_paymentOrderId_createdAt_id_idx" ON "PaymentOrderEvent"("paymentOrderId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "PaymentOrderEvent_eventType_createdAt_idx" ON "PaymentOrderEvent"("eventType", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentGatewayRoute_countryCode_enabled_priority_idx" ON "PaymentGatewayRoute"("countryCode", "enabled", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentGatewayRoute_countryCode_gateway_key" ON "PaymentGatewayRoute"("countryCode", "gateway");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_slug_key" ON "SubscriptionPlan"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_appleProductId_key" ON "SubscriptionPlan"("appleProductId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_googleProductId_key" ON "SubscriptionPlan"("googleProductId");

-- CreateIndex
CREATE INDEX "SubscriptionPlan_status_idx" ON "SubscriptionPlan"("status");

-- CreateIndex
CREATE INDEX "SubscriptionPlanPrice_countryCode_idx" ON "SubscriptionPlanPrice"("countryCode");

-- CreateIndex
CREATE INDEX "SubscriptionPlanPrice_discountStartsAt_discountEndsAt_idx" ON "SubscriptionPlanPrice"("discountStartsAt", "discountEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlanPrice_planId_currencyCode_countryCode_key" ON "SubscriptionPlanPrice"("planId", "currencyCode", "countryCode");

-- CreateIndex
CREATE INDEX "SubscriptionPlanPriceHistory_planId_countryCode_effectiveFr_idx" ON "SubscriptionPlanPriceHistory"("planId", "countryCode", "effectiveFrom", "effectiveTo");

-- CreateIndex
CREATE INDEX "SubscriptionPlanPriceHistory_planId_effectiveFrom_effective_idx" ON "SubscriptionPlanPriceHistory"("planId", "effectiveFrom", "effectiveTo");

-- CreateIndex
CREATE INDEX "SubscriptionPlanPriceHistory_priceId_effectiveFrom_idx" ON "SubscriptionPlanPriceHistory"("priceId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "UserSubscription_userId_status_createdAt_idx" ON "UserSubscription"("userId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "UserSubscription_status_expiresAt_idx" ON "UserSubscription"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "UserSubscription_storeTransactionId_idx" ON "UserSubscription"("storeTransactionId");

-- CreateIndex
CREATE INDEX "UserSubscription_expiresAt_idx" ON "UserSubscription"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "UserSubscription_storePlatform_storeTransactionId_key" ON "UserSubscription"("storePlatform", "storeTransactionId");

-- CreateIndex
CREATE INDEX "SubscriptionEvent_subscriptionId_idx" ON "SubscriptionEvent"("subscriptionId");

-- CreateIndex
CREATE INDEX "SubscriptionEvent_eventType_idx" ON "SubscriptionEvent"("eventType");

-- CreateIndex
CREATE INDEX "SubscriptionEvent_storeEventId_idx" ON "SubscriptionEvent"("storeEventId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionEvent_storePlatform_storeEventId_key" ON "SubscriptionEvent"("storePlatform", "storeEventId");

-- CreateIndex
CREATE INDEX "ChatRoom_userOneId_updatedAt_idx" ON "ChatRoom"("userOneId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "ChatRoom_userTwoId_updatedAt_idx" ON "ChatRoom"("userTwoId", "updatedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "ChatRoom_userOneId_userTwoId_key" ON "ChatRoom"("userOneId", "userTwoId");

-- CreateIndex
CREATE INDEX "Message_roomId_createdAt_idx" ON "Message"("roomId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Message_roomId_senderId_createdAt_idx" ON "Message"("roomId", "senderId", "createdAt") WHERE ("readAt" IS NULL);

-- CreateIndex
CREATE INDEX "Message_createdAt_idx" ON "Message"("createdAt");

-- CreateIndex
CREATE INDEX "Message_readAt_idx" ON "Message"("readAt");

-- CreateIndex
CREATE INDEX "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Notification_userId_createdAt_id_idx" ON "Notification"("userId", "createdAt" DESC, "id" DESC) WHERE ("isDismissed" = false);

-- CreateIndex
CREATE INDEX "Notification_userId_isRead_idx" ON "Notification"("userId", "isRead") WHERE ("isDismissed" = false);

-- CreateIndex
CREATE INDEX "Notification_userId_category_idx" ON "Notification"("userId", "category");

-- CreateIndex
CREATE INDEX "Notification_createdAt_idx" ON "Notification"("createdAt");

-- CreateIndex
CREATE INDEX "DsarExport_userId_requestedAt_idx" ON "DsarExport"("userId", "requestedAt" DESC);

-- CreateIndex
CREATE INDEX "DsarExport_status_idx" ON "DsarExport"("status");

-- CreateIndex
CREATE INDEX "WhatsAppDeliveryTracker_status_nextActionAt_idx" ON "WhatsAppDeliveryTracker"("status", "nextActionAt");

-- CreateIndex
CREATE INDEX "WhatsAppDeliveryTracker_status_lockedAt_idx" ON "WhatsAppDeliveryTracker"("status", "lockedAt");

-- CreateIndex
CREATE INDEX "WhatsAppDeliveryTracker_recipientPhoneHash_notificationType_idx" ON "WhatsAppDeliveryTracker"("recipientPhoneHash", "notificationType", "status");

-- CreateIndex
CREATE INDEX "WhatsAppDeliveryTracker_recipientPhoneHash_createdAt_idx" ON "WhatsAppDeliveryTracker"("recipientPhoneHash", "createdAt");

-- CreateIndex
CREATE INDEX "WhatsAppDeliveryTracker_userId_idx" ON "WhatsAppDeliveryTracker"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "AdminUser_adminSub_key" ON "AdminUser"("adminSub");

-- CreateIndex
CREATE UNIQUE INDEX "AdminUser_email_key" ON "AdminUser"("email");

-- CreateIndex
CREATE INDEX "AdminUser_isActive_idx" ON "AdminUser"("isActive");

-- CreateIndex
CREATE INDEX "AdminUser_totpEnabled_idx" ON "AdminUser"("totpEnabled");

-- CreateIndex
CREATE INDEX "AdminTotpBackupCode_adminUserId_usedAt_idx" ON "AdminTotpBackupCode"("adminUserId", "usedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdminTotpBackupCode_adminUserId_codeHash_key" ON "AdminTotpBackupCode"("adminUserId", "codeHash");

-- CreateIndex
CREATE INDEX "UserReport_reporterUserId_createdAt_idx" ON "UserReport"("reporterUserId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "UserReport_reportedUserId_status_idx" ON "UserReport"("reportedUserId", "status");

-- CreateIndex
CREATE INDEX "UserReport_status_createdAt_idx" ON "UserReport"("status", "createdAt" ASC);

-- AddForeignKey
ALTER TABLE "UserProfile" ADD CONSTRAINT "UserProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthCredential" ADD CONSTRAINT "AuthCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthCredential" ADD CONSTRAINT "AuthCredential_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "Identity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Identity" ADD CONSTRAINT "Identity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Like" ADD CONSTRAINT "Like_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Like" ADD CONSTRAINT "Like_targetIdentityId_fkey" FOREIGN KEY ("targetIdentityId") REFERENCES "Identity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_userOneId_fkey" FOREIGN KEY ("userOneId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_userTwoId_fkey" FOREIGN KEY ("userTwoId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_likeOneId_fkey" FOREIGN KEY ("likeOneId") REFERENCES "Like"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_likeTwoId_fkey" FOREIGN KEY ("likeTwoId") REFERENCES "Like"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Block" ADD CONSTRAINT "Block_blockerUserId_fkey" FOREIGN KEY ("blockerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Block" ADD CONSTRAINT "Block_blockedUserId_fkey" FOREIGN KEY ("blockedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSession" ADD CONSTRAINT "UserSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditLedger" ADD CONSTRAINT "CreditLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentLedger" ADD CONSTRAINT "ConsentLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserLegalConsent" ADD CONSTRAINT "UserLegalConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserLegalConsent" ADD CONSTRAINT "UserLegalConsent_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "LegalDocumentVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_refundTransactionId_fkey" FOREIGN KEY ("refundTransactionId") REFERENCES "Transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_chargebackTransactionId_fkey" FOREIGN KEY ("chargebackTransactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "PaymentRefund"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "PaymentDispute"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlanPrice" ADD CONSTRAINT "SubscriptionPlanPrice_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlanPriceHistory" ADD CONSTRAINT "SubscriptionPlanPriceHistory_priceId_fkey" FOREIGN KEY ("priceId") REFERENCES "SubscriptionPlanPrice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlanPriceHistory" ADD CONSTRAINT "SubscriptionPlanPriceHistory_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionEvent" ADD CONSTRAINT "SubscriptionEvent_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "UserSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "ChatRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DsarExport" ADD CONSTRAINT "DsarExport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppDeliveryTracker" ADD CONSTRAINT "WhatsAppDeliveryTracker_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdminTotpBackupCode" ADD CONSTRAINT "AdminTotpBackupCode_adminUserId_fkey" FOREIGN KEY ("adminUserId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserReport" ADD CONSTRAINT "UserReport_reporterUserId_fkey" FOREIGN KEY ("reporterUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserReport" ADD CONSTRAINT "UserReport_reportedUserId_fkey" FOREIGN KEY ("reportedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
