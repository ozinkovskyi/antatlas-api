-- CreateEnum
CREATE TYPE "CoverageGapKind" AS ENUM ('repo', 'spec', 'space', 'service_node');

-- CreateTable
CREATE TABLE "coverage_gap_dismissals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "kind" "CoverageGapKind" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "reason" TEXT,
    "dismissedByClerkUserId" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coverage_gap_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "coverage_gap_dismissals_orgId_dismissedAt_idx" ON "coverage_gap_dismissals"("orgId", "dismissedAt");

-- CreateIndex
CREATE UNIQUE INDEX "coverage_gap_dismissals_orgId_kind_subjectId_key" ON "coverage_gap_dismissals"("orgId", "kind", "subjectId");

-- AddForeignKey
ALTER TABLE "coverage_gap_dismissals" ADD CONSTRAINT "coverage_gap_dismissals_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
