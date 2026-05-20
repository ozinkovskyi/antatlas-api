-- CreateEnum
CREATE TYPE "FreshnessSkipReason" AS ENUM ('NO_DOC_SOURCE', 'NO_TRUSTED_MATCH', 'MATCH_UNTRUSTED_MID_COMPUTE', 'NO_RELEVANT_EVENTS', 'NO_TRANSITION', 'DEDUP_OPEN_PROPOSAL');

-- CreateTable
CREATE TABLE "freshness_skip_events" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "pageId" TEXT,
    "docSourceId" TEXT,
    "repoId" TEXT,
    "reason" "FreshnessSkipReason" NOT NULL,
    "syncJobId" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "freshness_skip_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "freshness_skip_events_orgId_repoId_occurredAt_idx" ON "freshness_skip_events"("orgId", "repoId", "occurredAt");

-- CreateIndex
CREATE INDEX "freshness_skip_events_orgId_reason_occurredAt_idx" ON "freshness_skip_events"("orgId", "reason", "occurredAt");

-- CreateIndex
CREATE INDEX "freshness_skip_events_syncJobId_idx" ON "freshness_skip_events"("syncJobId");

-- AddForeignKey
ALTER TABLE "freshness_skip_events" ADD CONSTRAINT "freshness_skip_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
