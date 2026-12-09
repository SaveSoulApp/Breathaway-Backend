-- CreateEnum
CREATE TYPE "WhatsAppDeliveryStatus" AS ENUM ('AWAITING_STATUS', 'PENDING_RETRY', 'PROCESSING', 'EXHAUSTED');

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

-- AddForeignKey
ALTER TABLE "WhatsAppDeliveryTracker" ADD CONSTRAINT "WhatsAppDeliveryTracker_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
