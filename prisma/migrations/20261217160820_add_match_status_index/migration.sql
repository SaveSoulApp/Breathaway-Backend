-- DropIndex
DROP INDEX "Match_userOneId_deletedAt_idx";

-- DropIndex
DROP INDEX "Match_userTwoId_deletedAt_idx";

-- CreateIndex
CREATE INDEX "Match_userOneId_deletedAt_status_idx" ON "Match"("userOneId", "deletedAt", "status");

-- CreateIndex
CREATE INDEX "Match_userTwoId_deletedAt_status_idx" ON "Match"("userTwoId", "deletedAt", "status");

-- CreateIndex
CREATE INDEX "Match_status_idx" ON "Match"("status");
