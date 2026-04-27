-- CreateEnum
CREATE TYPE "MatchDecisionAction" AS ENUM ('accepted', 'rejected', 'deferred', 'edited', 'auto_linked', 'auto_unmapped');

-- CreateTable
CREATE TABLE "match_decision_logs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "matchId" TEXT,
    "docSourceId" TEXT NOT NULL,
    "repoId" TEXT,
    "specId" TEXT,
    "previousStatus" "MatchStatus",
    "newStatus" "MatchStatus" NOT NULL,
    "score" DOUBLE PRECISION,
    "signalsSnapshot" JSONB NOT NULL,
    "decision" "MatchDecisionAction" NOT NULL,
    "decidedBy" "MatchDecidedBy" NOT NULL,
    "decidedByUserId" TEXT,
    "reason" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "match_decision_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "match_decision_logs_orgId_decidedAt_idx" ON "match_decision_logs"("orgId", "decidedAt");

-- CreateIndex
CREATE INDEX "match_decision_logs_matchId_idx" ON "match_decision_logs"("matchId");

-- CreateIndex
CREATE INDEX "match_decision_logs_docSourceId_idx" ON "match_decision_logs"("docSourceId");

-- CreateIndex
CREATE INDEX "match_decision_logs_orgId_decision_idx" ON "match_decision_logs"("orgId", "decision");

-- AddForeignKey
ALTER TABLE "match_decision_logs" ADD CONSTRAINT "match_decision_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_decision_logs" ADD CONSTRAINT "match_decision_logs_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "doc_code_matches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_decision_logs" ADD CONSTRAINT "match_decision_logs_docSourceId_fkey" FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_decision_logs" ADD CONSTRAINT "match_decision_logs_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

