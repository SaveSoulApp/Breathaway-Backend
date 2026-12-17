/*
  Warnings:

  - A unique constraint covering the columns `[storePlatform,storeEventId]` on the table `SubscriptionEvent` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[storePlatform,storeTransactionId]` on the table `UserSubscription` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionEvent_storePlatform_storeEventId_key" ON "SubscriptionEvent"("storePlatform", "storeEventId");

-- CreateIndex
CREATE UNIQUE INDEX "UserSubscription_storePlatform_storeTransactionId_key" ON "UserSubscription"("storePlatform", "storeTransactionId");
