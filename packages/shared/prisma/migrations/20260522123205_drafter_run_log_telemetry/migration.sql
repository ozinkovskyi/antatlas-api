-- AlterTable
ALTER TABLE "doc_update_proposals" ADD COLUMN     "draftAutoRepairs" JSONB;

-- CreateTable
CREATE TABLE "drafter_run_logs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "route" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "abstainReason" TEXT,
    "inputBytes" INTEGER NOT NULL,
    "outputBytes" INTEGER,
    "elapsedMs" INTEGER NOT NULL,
    "autoRepairs" JSONB,
    "structuralIssues" JSONB,

    CONSTRAINT "drafter_run_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "drafter_run_logs_orgId_createdAt_idx" ON "drafter_run_logs"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "drafter_run_logs_proposalId_idx" ON "drafter_run_logs"("proposalId");

-- AddForeignKey
ALTER TABLE "drafter_run_logs" ADD CONSTRAINT "drafter_run_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drafter_run_logs" ADD CONSTRAINT "drafter_run_logs_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "doc_update_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
