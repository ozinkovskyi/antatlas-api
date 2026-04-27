-- CreateEnum
CREATE TYPE "DocType" AS ENUM ('service', 'overview', 'runbook', 'rfc', 'postmortem', 'onboarding', 'unmapped');

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('auto_linked', 'needs_review', 'rejected', 'unmapped');

-- CreateEnum
CREATE TYPE "MatchDecidedBy" AS ENUM ('system', 'human');

-- CreateTable
CREATE TABLE "doc_code_matches" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "docSourceId" TEXT NOT NULL,
    "repoId" TEXT,
    "specId" TEXT,
    "serviceId" TEXT,
    "docType" "DocType" NOT NULL DEFAULT 'unmapped',
    "status" "MatchStatus" NOT NULL DEFAULT 'unmapped',
    "score" DOUBLE PRECISION,
    "decidedBy" "MatchDecidedBy" NOT NULL DEFAULT 'system',
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doc_code_matches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "doc_code_matches_orgId_status_idx" ON "doc_code_matches"("orgId", "status");

-- CreateIndex
CREATE INDEX "doc_code_matches_orgId_docType_idx" ON "doc_code_matches"("orgId", "docType");

-- CreateIndex
CREATE INDEX "doc_code_matches_docSourceId_idx" ON "doc_code_matches"("docSourceId");

-- CreateIndex
CREATE INDEX "doc_code_matches_repoId_idx" ON "doc_code_matches"("repoId");

-- AddForeignKey
ALTER TABLE "doc_code_matches" ADD CONSTRAINT "doc_code_matches_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_code_matches" ADD CONSTRAINT "doc_code_matches_docSourceId_fkey" FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_code_matches" ADD CONSTRAINT "doc_code_matches_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_code_matches" ADD CONSTRAINT "doc_code_matches_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "service_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

