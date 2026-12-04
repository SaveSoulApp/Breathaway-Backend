-- AlterTable
ALTER TABLE "Like" ADD COLUMN     "notifyRecipientAnonymously" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "senderHintIdentityId" TEXT,
ADD COLUMN     "senderMaskedHint" TEXT;
