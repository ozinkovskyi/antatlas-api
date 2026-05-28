-- AlterTable
ALTER TABLE "organization_settings" ADD COLUMN     "memberCap" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN     "monthlyTokenQuota" INTEGER NOT NULL DEFAULT 10000000,
ADD COLUMN     "overageEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "overageHardCapMultiplier" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "overageRatePer1MMicros" INTEGER NOT NULL DEFAULT 5000000,
ADD COLUMN     "pilotMode" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "ai_usage_events" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadInputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheCreationInputTokens" INTEGER NOT NULL DEFAULT 0,
    "usdCostMicros" INTEGER NOT NULL,
    "anthropicMessageId" TEXT,
    "jobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_usage_counters" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "totalCostMicros" INTEGER NOT NULL DEFAULT 0,
    "callCount" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_usage_counters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_usage_events_anthropicMessageId_key" ON "ai_usage_events"("anthropicMessageId");

-- CreateIndex
CREATE INDEX "ai_usage_events_orgId_createdAt_idx" ON "ai_usage_events"("orgId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ai_usage_events_orgId_role_createdAt_idx" ON "ai_usage_events"("orgId", "role", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "org_usage_counters_orgId_periodStart_key" ON "org_usage_counters"("orgId", "periodStart");

-- AddForeignKey
ALTER TABLE "ai_usage_events" ADD CONSTRAINT "ai_usage_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_usage_counters" ADD CONSTRAINT "org_usage_counters_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
