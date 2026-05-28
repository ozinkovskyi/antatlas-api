-- CreateTable
CREATE TABLE "feature_toggle_overrides" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "enabled" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdByClerkUserId" TEXT,
    "updatedByClerkUserId" TEXT,

    CONSTRAINT "feature_toggle_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "feature_toggle_overrides_key_enabled_idx" ON "feature_toggle_overrides"("key", "enabled");

-- CreateIndex
CREATE INDEX "feature_toggle_overrides_orgId_idx" ON "feature_toggle_overrides"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "feature_toggle_overrides_orgId_key_key" ON "feature_toggle_overrides"("orgId", "key");

-- AddForeignKey
ALTER TABLE "feature_toggle_overrides" ADD CONSTRAINT "feature_toggle_overrides_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

