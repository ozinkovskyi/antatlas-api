CREATE TYPE "DocProposalStatus" AS ENUM ('open', 'dismissed', 'applied');

CREATE TABLE "doc_update_proposals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "docSourceId" TEXT NOT NULL,
    "triggeringState" "FreshnessState" NOT NULL,
    "status" "DocProposalStatus" NOT NULL DEFAULT 'open',
    "changeSummary" TEXT,
    "relatedCommits" JSONB,
    "dismissedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doc_update_proposals_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "doc_update_proposals_orgId_status_idx" ON "doc_update_proposals"("orgId", "status");
CREATE INDEX "doc_update_proposals_matchId_status_idx" ON "doc_update_proposals"("matchId", "status");
CREATE INDEX "doc_update_proposals_docSourceId_idx" ON "doc_update_proposals"("docSourceId");

ALTER TABLE "doc_update_proposals" ADD CONSTRAINT "doc_update_proposals_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "doc_update_proposals" ADD CONSTRAINT "doc_update_proposals_matchId_fkey"
    FOREIGN KEY ("matchId") REFERENCES "doc_code_matches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "doc_update_proposals" ADD CONSTRAINT "doc_update_proposals_docSourceId_fkey"
    FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;
