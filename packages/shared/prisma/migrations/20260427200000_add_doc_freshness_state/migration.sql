-- CreateEnum
CREATE TYPE "FreshnessState" AS ENUM ('fresh', 'drifting', 'stale', 'unknown');

-- CreateTable
CREATE TABLE "doc_freshness_states" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "docSourceId" TEXT NOT NULL,
    "matchId" TEXT,
    "state" "FreshnessState" NOT NULL,
    "reason" TEXT,
    "lastRelevantRepoChangeAt" TIMESTAMP(3),
    "lastRelevantSpecChangeAt" TIMESTAMP(3),
    "lastDocUpdateAt" TIMESTAMP(3),
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doc_freshness_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "doc_freshness_states_orgId_state_idx" ON "doc_freshness_states"("orgId", "state");

-- CreateIndex
CREATE INDEX "doc_freshness_states_orgId_computedAt_idx" ON "doc_freshness_states"("orgId", "computedAt");

-- CreateIndex
CREATE INDEX "doc_freshness_states_matchId_idx" ON "doc_freshness_states"("matchId");

-- CreateIndex
CREATE UNIQUE INDEX "doc_freshness_states_orgId_docSourceId_key" ON "doc_freshness_states"("orgId", "docSourceId");

-- AddForeignKey
ALTER TABLE "doc_freshness_states" ADD CONSTRAINT "doc_freshness_states_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_freshness_states" ADD CONSTRAINT "doc_freshness_states_docSourceId_fkey" FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_freshness_states" ADD CONSTRAINT "doc_freshness_states_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "doc_code_matches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
