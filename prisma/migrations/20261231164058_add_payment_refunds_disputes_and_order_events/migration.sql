-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'WON', 'LOST');

-- CreateEnum
CREATE TYPE "PaymentOrderEventType" AS ENUM ('ORDER_CREATED', 'PAYMENT_CAPTURED', 'PAYMENT_FAILED', 'PAYMENT_EXPIRED', 'REFUND_PROCESSED', 'DISPUTE_OPENED', 'CREDITS_REVOKED', 'LIKES_VOIDED', 'LIKES_RESTORED', 'ACCOUNT_SUSPENDED', 'DISPUTE_WON', 'DISPUTE_LOST', 'CREDITS_RESTORED', 'ACCOUNT_RESTORED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "CreditSource" ADD VALUE 'REFUND';
ALTER TYPE "CreditSource" ADD VALUE 'CHARGEBACK';
ALTER TYPE "CreditSource" ADD VALUE 'DISPUTE_REVERSAL';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentOrderStatus" ADD VALUE 'PARTIALLY_REFUNDED';
ALTER TYPE "PaymentOrderStatus" ADD VALUE 'DISPUTED';
ALTER TYPE "PaymentOrderStatus" ADD VALUE 'CHARGED_BACK';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TransactionStatus" ADD VALUE 'DISPUTED';
ALTER TYPE "TransactionStatus" ADD VALUE 'CHARGED_BACK';

-- AlterEnum
ALTER TYPE "TransactionType" ADD VALUE 'CHARGEBACK';

-- CreateTable
CREATE TABLE "PaymentRefund" (
    "id" TEXT NOT NULL,
    "paymentOrderId" TEXT NOT NULL,
    "userId" TEXT,
    "refundTransactionId" TEXT NOT NULL,
    "gateway" "PaymentGateway" NOT NULL,
    "gatewayRefundId" TEXT NOT NULL,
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
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "amount" INTEGER NOT NULL,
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
    "closedAt" TIMESTAMPTZ,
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
CREATE INDEX "PaymentDispute_openedAt_idx" ON "PaymentDispute"("openedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentDispute_gateway_gatewayDisputeId_key" ON "PaymentDispute"("gateway", "gatewayDisputeId");

-- CreateIndex
CREATE INDEX "PaymentOrderEvent_paymentOrderId_createdAt_id_idx" ON "PaymentOrderEvent"("paymentOrderId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "PaymentOrderEvent_eventType_createdAt_idx" ON "PaymentOrderEvent"("eventType", "createdAt");

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_refundTransactionId_fkey" FOREIGN KEY ("refundTransactionId") REFERENCES "Transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_chargebackTransactionId_fkey" FOREIGN KEY ("chargebackTransactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "PaymentRefund"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "PaymentDispute"("id") ON DELETE SET NULL ON UPDATE CASCADE;
