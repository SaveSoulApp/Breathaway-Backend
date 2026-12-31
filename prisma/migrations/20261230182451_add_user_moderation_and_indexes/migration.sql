/*
  Warnings:

  - A unique constraint covering the columns `[source,referenceId]` on the table `CreditLedger` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[gateway,gatewayTransactionId,type]` on the table `Transaction` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'BANNED');

-- CreateEnum
CREATE TYPE "UserReportReason" AS ENUM ('HARASSMENT', 'SPAM', 'INAPPROPRIATE_CONTENT', 'IMPERSONATION', 'SCAM_OR_FRAUD', 'UNDERAGE', 'OTHER');

-- CreateEnum
CREATE TYPE "UserReportStatus" AS ENUM ('PENDING', 'UNDER_REVIEW', 'RESOLVED_ACTION_TAKEN', 'DISMISSED');

-- DropIndex
DROP INDEX "ChatRoom_userOneId_idx";

-- DropIndex
DROP INDEX "ChatRoom_userTwoId_idx";

-- DropIndex
DROP INDEX "CreditLedger_userId_idx";

-- DropIndex
DROP INDEX "Device_userId_idx";

-- DropIndex
DROP INDEX "Like_senderUserId_deletedAt_status_idx";

-- DropIndex
DROP INDEX "Like_targetIdentityId_idx";

-- DropIndex
DROP INDEX "Match_userOneId_deletedAt_status_idx";

-- DropIndex
DROP INDEX "Match_userTwoId_deletedAt_status_idx";

-- DropIndex
DROP INDEX "Message_roomId_idx";

-- DropIndex
DROP INDEX "Notification_userId_isRead_idx";

-- DropIndex
DROP INDEX "PaymentOrder_userId_idx";

-- DropIndex
DROP INDEX "Transaction_gateway_gatewayTransactionId_key";

-- DropIndex
DROP INDEX "Transaction_userId_idx";

-- DropIndex
DROP INDEX "UserSession_userId_idx";

-- DropIndex
DROP INDEX "UserSubscription_userId_idx";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "bannedAt" TIMESTAMPTZ,
ADD COLUMN     "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "statusReason" VARCHAR(512),
ADD COLUMN     "suspendedUntil" TIMESTAMPTZ;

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
CREATE INDEX "UserReport_reporterUserId_createdAt_idx" ON "UserReport"("reporterUserId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "UserReport_reportedUserId_status_idx" ON "UserReport"("reportedUserId", "status");

-- CreateIndex
CREATE INDEX "UserReport_status_createdAt_idx" ON "UserReport"("status", "createdAt" ASC);

-- CreateIndex
CREATE INDEX "ChatRoom_userOneId_updatedAt_idx" ON "ChatRoom"("userOneId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "ChatRoom_userTwoId_updatedAt_idx" ON "ChatRoom"("userTwoId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "CreditLedger_userId_referenceId_idx" ON "CreditLedger"("userId", "referenceId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditLedger_source_referenceId_key" ON "CreditLedger"("source", "referenceId") WHERE ("source" = 'EXPIRED');

-- CreateIndex
CREATE INDEX "Device_userId_createdAt_idx" ON "Device"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Device_userId_isActive_deviceId_idx" ON "Device"("userId", "isActive", "deviceId");

-- CreateIndex
CREATE INDEX "Device_createdAt_idx" ON "Device"("createdAt");

-- CreateIndex
CREATE INDEX "Like_senderUserId_deletedAt_status_createdAt_idx" ON "Like"("senderUserId", "deletedAt", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Like_targetIdentityId_status_deletedAt_idx" ON "Like"("targetIdentityId", "status", "deletedAt");

-- CreateIndex
CREATE INDEX "Like_deletedAt_createdAt_idx" ON "Like"("deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Match_userOneId_deletedAt_status_matchedAt_idx" ON "Match"("userOneId", "deletedAt", "status", "matchedAt" DESC);

-- CreateIndex
CREATE INDEX "Match_userTwoId_deletedAt_status_matchedAt_idx" ON "Match"("userTwoId", "deletedAt", "status", "matchedAt" DESC);

-- CreateIndex
CREATE INDEX "Match_deletedAt_matchedAt_idx" ON "Match"("deletedAt", "matchedAt");

-- CreateIndex
CREATE INDEX "Message_roomId_senderId_createdAt_idx" ON "Message"("roomId", "senderId", "createdAt") WHERE ("readAt" IS NULL);

-- CreateIndex
CREATE INDEX "Message_createdAt_idx" ON "Message"("createdAt");

-- CreateIndex
CREATE INDEX "Message_readAt_idx" ON "Message"("readAt");

-- CreateIndex
CREATE INDEX "Notification_userId_createdAt_id_idx" ON "Notification"("userId", "createdAt" DESC, "id" DESC) WHERE ("isDismissed" = false);

-- CreateIndex
CREATE INDEX "Notification_userId_isRead_idx" ON "Notification"("userId", "isRead") WHERE ("isDismissed" = false);

-- CreateIndex
CREATE INDEX "Notification_createdAt_idx" ON "Notification"("createdAt");

-- CreateIndex
CREATE INDEX "PaymentOrder_userId_createdAt_idx" ON "PaymentOrder"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Transaction_gateway_gatewayTransactionId_idx" ON "Transaction"("gateway", "gatewayTransactionId");

-- CreateIndex
CREATE INDEX "Transaction_userId_occurredAt_idx" ON "Transaction"("userId", "occurredAt" DESC);

-- CreateIndex
CREATE INDEX "Transaction_type_status_occurredAt_idx" ON "Transaction"("type", "status", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_gateway_gatewayTransactionId_type_key" ON "Transaction"("gateway", "gatewayTransactionId", "type");

-- CreateIndex
CREATE INDEX "User_deletedAt_createdAt_idx" ON "User"("deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "User_status_idx" ON "User"("status");

-- CreateIndex
CREATE INDEX "UserSession_revokedAt_idx" ON "UserSession"("revokedAt");

-- CreateIndex
CREATE INDEX "UserSession_createdAt_userId_idx" ON "UserSession"("createdAt", "userId");

-- CreateIndex
CREATE INDEX "UserSubscription_userId_status_createdAt_idx" ON "UserSubscription"("userId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "UserSubscription_status_expiresAt_idx" ON "UserSubscription"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "UserReport" ADD CONSTRAINT "UserReport_reporterUserId_fkey" FOREIGN KEY ("reporterUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserReport" ADD CONSTRAINT "UserReport_reportedUserId_fkey" FOREIGN KEY ("reportedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
