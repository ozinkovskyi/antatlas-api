-- CreateEnum
CREATE TYPE "SignalType" AS ENUM ('repo_name', 'repo_url', 'service_name', 'spec_endpoint', 'spec_schema', 'operation_id', 'codeowners', 'file_path', 'package_name', 'doc_link', 'manual_override', 'llm_semantic_support');

-- CreateTable
CREATE TABLE "match_signals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "type" "SignalType" NOT NULL,
    "source" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL,
    "evidenceText" TEXT,
    "evidenceLocation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "match_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "match_signals_matchId_idx" ON "match_signals"("matchId");

-- CreateIndex
CREATE INDEX "match_signals_orgId_type_idx" ON "match_signals"("orgId", "type");

-- AddForeignKey
ALTER TABLE "match_signals" ADD CONSTRAINT "match_signals_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_signals" ADD CONSTRAINT "match_signals_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "doc_code_matches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

