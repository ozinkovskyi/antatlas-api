-- CreateEnum
CREATE TYPE "SourceFetchResult" AS ENUM ('ok', 'empty', 'error');

-- CreateTable
CREATE TABLE "source_fetch_audits" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "result" "SourceFetchResult" NOT NULL,
    "errorMessage" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retainedUntil" TIMESTAMP(3),

    CONSTRAINT "source_fetch_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "source_fetch_audits_orgId_fetchedAt_idx" ON "source_fetch_audits"("orgId", "fetchedAt");

-- CreateIndex
CREATE INDEX "source_fetch_audits_orgId_provider_fetchedAt_idx" ON "source_fetch_audits"("orgId", "provider", "fetchedAt");

-- AddForeignKey
ALTER TABLE "source_fetch_audits" ADD CONSTRAINT "source_fetch_audits_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
