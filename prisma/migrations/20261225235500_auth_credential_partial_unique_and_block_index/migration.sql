-- Drop old nullable composite unique indexes that failed to enforce active uniqueness in PostgreSQL
DROP INDEX "AuthCredential_userId_type_deletedAt_key";
DROP INDEX "AuthCredential_valueHash_deletedAt_key";

-- Create partial unique indexes enforcing uniqueness across active (non-deleted) credentials only
CREATE UNIQUE INDEX "AuthCredential_valueHash_key" ON "AuthCredential"("valueHash") WHERE ("deletedAt" IS NULL);
CREATE UNIQUE INDEX "AuthCredential_userId_type_key" ON "AuthCredential"("userId", "type") WHERE ("deletedAt" IS NULL);

-- Add missing index on Block(blockedUserId, deletedAt) for bidirectional block lookups
CREATE INDEX "Block_blockedUserId_deletedAt_idx" ON "Block"("blockedUserId", "deletedAt");
