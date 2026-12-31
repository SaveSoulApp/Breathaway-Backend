-- CreateEnum
CREATE TYPE "DisputeType" AS ENUM ('INQUIRY', 'CHARGEBACK', 'PRE_ARBITRATION', 'ARBITRATION');

-- CreateEnum
CREATE TYPE "PaymentRefundType" AS ENUM ('MERCHANT_INITIATED', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "PaymentEventActorType" AS ENUM ('WEBHOOK', 'SYSTEM', 'ADMIN');

-- CreateEnum
CREATE TYPE "PaymentResolutionSource" AS ENUM ('WEBHOOK', 'ADMIN');

-- AlterEnum
ALTER TYPE "DisputeStatus" ADD VALUE 'CLOSED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentOrderEventType" ADD VALUE 'INQUIRY_OPENED';
ALTER TYPE "PaymentOrderEventType" ADD VALUE 'INQUIRY_CLOSED';
ALTER TYPE "PaymentOrderEventType" ADD VALUE 'DISPUTE_UPDATED';
ALTER TYPE "PaymentOrderEventType" ADD VALUE 'CREDITS_ADJUSTED';
ALTER TYPE "PaymentOrderEventType" ADD VALUE 'ADMIN_HOLD_LIFTED';
ALTER TYPE "PaymentOrderEventType" ADD VALUE 'ADMIN_DISPUTE_RESOLVED';

-- DropForeignKey
ALTER TABLE "PaymentDispute" DROP CONSTRAINT "PaymentDispute_paymentOrderId_fkey";

-- DropForeignKey
ALTER TABLE "PaymentOrder" DROP CONSTRAINT "PaymentOrder_userId_fkey";

-- DropForeignKey
ALTER TABLE "PaymentOrderEvent" DROP CONSTRAINT "PaymentOrderEvent_paymentOrderId_fkey";

-- DropForeignKey
ALTER TABLE "PaymentRefund" DROP CONSTRAINT "PaymentRefund_paymentOrderId_fkey";

-- AlterTable
ALTER TABLE "PaymentDispute" ADD COLUMN     "disputeType" "DisputeType" NOT NULL DEFAULT 'CHARGEBACK',
ADD COLUMN     "feeAmount" INTEGER,
ADD COLUMN     "gatewayStatus" VARCHAR(64),
ADD COLUMN     "paymentMethod" VARCHAR(32),
ADD COLUMN     "resolutionSource" "PaymentResolutionSource",
ADD COLUMN     "resolvedBy" VARCHAR(128),
ADD COLUMN     "respondBy" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "PaymentOrder" ADD COLUMN     "userPhoneHash" BYTEA,
ALTER COLUMN "userId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "PaymentOrderEvent" ADD COLUMN     "actorId" VARCHAR(128),
ADD COLUMN     "actorType" "PaymentEventActorType" NOT NULL DEFAULT 'SYSTEM';

-- AlterTable
ALTER TABLE "PaymentRefund" ADD COLUMN     "acquirerRef" VARCHAR(128),
ADD COLUMN     "gatewayStatus" VARCHAR(64),
ADD COLUMN     "refundType" "PaymentRefundType" NOT NULL DEFAULT 'MERCHANT_INITIATED';

-- AlterTable
ALTER TABLE "Transaction" ALTER COLUMN "amount" SET DATA TYPE DECIMAL(14,3);

-- CreateIndex
CREATE INDEX "PaymentDispute_status_respondBy_idx" ON "PaymentDispute"("status", "respondBy");

-- CreateIndex
CREATE INDEX "PaymentOrder_userPhoneHash_idx" ON "PaymentOrder"("userPhoneHash");

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentDispute" ADD CONSTRAINT "PaymentDispute_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrderEvent" ADD CONSTRAINT "PaymentOrderEvent_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
