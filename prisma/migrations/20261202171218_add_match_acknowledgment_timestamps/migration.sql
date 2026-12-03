-- AlterTable
ALTER TABLE "Match" ADD COLUMN     "userOneAcknowledgedAt" TIMESTAMPTZ,
ADD COLUMN     "userTwoAcknowledgedAt" TIMESTAMPTZ;
