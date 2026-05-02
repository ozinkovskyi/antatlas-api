-- CreateEnum
CREATE TYPE "ChangeEventSource" AS ENUM ('push', 'pr_merge', 'backfill');

-- CreateEnum
CREATE TYPE "FileChangeKind" AS ENUM ('added', 'removed', 'modified', 'renamed');

-- CreateEnum
CREATE TYPE "FileCategory" AS ENUM ('api', 'schema', 'doc', 'test', 'config', 'infra', 'other');

-- CreateTable
CREATE TABLE "repo_change_events" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "parentSha" TEXT,
    "authorLogin" TEXT,
    "authoredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" "ChangeEventSource" NOT NULL,
    "prNumber" INTEGER,

    CONSTRAINT "repo_change_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "changed_file_signals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "changeKind" "FileChangeKind" NOT NULL,
    "category" "FileCategory" NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "changed_file_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "repo_change_events_orgId_authoredAt_idx" ON "repo_change_events"("orgId", "authoredAt");

-- CreateIndex
CREATE INDEX "repo_change_events_orgId_repoId_authoredAt_idx" ON "repo_change_events"("orgId", "repoId", "authoredAt");

-- CreateIndex
CREATE UNIQUE INDEX "repo_change_events_orgId_repoId_commitSha_key" ON "repo_change_events"("orgId", "repoId", "commitSha");

-- CreateIndex
CREATE INDEX "changed_file_signals_orgId_eventId_idx" ON "changed_file_signals"("orgId", "eventId");

-- CreateIndex
CREATE INDEX "changed_file_signals_orgId_category_idx" ON "changed_file_signals"("orgId", "category");

-- AddForeignKey
ALTER TABLE "repo_change_events" ADD CONSTRAINT "repo_change_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_change_events" ADD CONSTRAINT "repo_change_events_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "changed_file_signals" ADD CONSTRAINT "changed_file_signals_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "repo_change_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
