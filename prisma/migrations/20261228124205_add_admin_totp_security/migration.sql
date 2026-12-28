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

-- AddForeignKey
ALTER TABLE "AdminTotpBackupCode" ADD CONSTRAINT "AdminTotpBackupCode_adminUserId_fkey" FOREIGN KEY ("adminUserId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
