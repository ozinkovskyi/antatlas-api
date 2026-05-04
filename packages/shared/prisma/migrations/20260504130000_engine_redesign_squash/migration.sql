-- ───────────────────────────────────────────────────────────────────────
-- ── 20260501124137_add_source_fetch_audit
-- ───────────────────────────────────────────────────────────────────────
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

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260501125749_add_repo_change_event_and_signals
-- ───────────────────────────────────────────────────────────────────────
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

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260501140036_add_unique_signal_per_event_path
-- ───────────────────────────────────────────────────────────────────────
/*
  Warnings:

  - A unique constraint covering the columns `[eventId,filePath]` on the table `changed_file_signals` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "changed_file_signals_eventId_filePath_key" ON "changed_file_signals"("eventId", "filePath");

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260501140617_add_spec_change_signals
-- ───────────────────────────────────────────────────────────────────────
-- CreateEnum
CREATE TYPE "SpecChangeType" AS ENUM ('endpoint_added', 'endpoint_removed', 'param_added', 'param_removed', 'param_required_added', 'response_shape_changed', 'schema_field_added', 'schema_field_removed', 'schema_field_type_changed', 'auth_requirement_changed');

-- CreateTable
CREATE TABLE "spec_change_signals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "specId" TEXT NOT NULL,
    "changeType" "SpecChangeType" NOT NULL,
    "pointer" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_change_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_specId_idx" ON "spec_change_signals"("orgId", "specId");

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_changeType_idx" ON "spec_change_signals"("orgId", "changeType");

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_eventId_idx" ON "spec_change_signals"("orgId", "eventId");

-- AddForeignKey
ALTER TABLE "spec_change_signals" ADD CONSTRAINT "spec_change_signals_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "repo_change_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spec_change_signals" ADD CONSTRAINT "spec_change_signals_specId_fkey" FOREIGN KEY ("specId") REFERENCES "specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260501141625_add_freshness_evidence_pointers
-- ───────────────────────────────────────────────────────────────────────
-- AlterTable
ALTER TABLE "doc_freshness_states" ADD COLUMN     "evidenceEventIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "evidenceSignalIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502105356_replace_confluence_content_with_fingerprint
-- ───────────────────────────────────────────────────────────────────────
/*
  Warnings:

  - You are about to drop the column `content` on the `confluence_pages` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "confluence_pages" DROP COLUMN "content",
ADD COLUMN     "structuralFingerprint" JSONB;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502110824_add_doc_in_repo_change_signals
-- ───────────────────────────────────────────────────────────────────────
-- CreateTable
CREATE TABLE "doc_in_repo_change_signals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "changeKind" "FileChangeKind" NOT NULL,
    "headingsAdded" TEXT[],
    "headingsRemoved" TEXT[],
    "linksAdded" TEXT[],
    "linksRemoved" TEXT[],
    "codeBlocksAdded" INTEGER NOT NULL DEFAULT 0,
    "codeBlocksRemoved" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doc_in_repo_change_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "doc_in_repo_change_signals_orgId_eventId_idx" ON "doc_in_repo_change_signals"("orgId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "doc_in_repo_change_signals_eventId_filePath_key" ON "doc_in_repo_change_signals"("eventId", "filePath");

-- AddForeignKey
ALTER TABLE "doc_in_repo_change_signals" ADD CONSTRAINT "doc_in_repo_change_signals_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "repo_change_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502111259_add_organization_settings
-- ───────────────────────────────────────────────────────────────────────
-- CreateTable
CREATE TABLE "organization_settings" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "categoryWeights" JSONB,
    "relevanceThreshold" DOUBLE PRECISION,
    "driftingMaxDays" INTEGER,
    "noLLMMode" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_settings_orgId_key" ON "organization_settings"("orgId");

-- AddForeignKey
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502112223_add_doc_source_evergreen
-- ───────────────────────────────────────────────────────────────────────
-- AlterTable
ALTER TABLE "doc_sources" ADD COLUMN     "evergreen" BOOLEAN NOT NULL DEFAULT false;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502112531_add_repo_change_event_commit_kind
-- ───────────────────────────────────────────────────────────────────────
-- AlterTable
ALTER TABLE "repo_change_events" ADD COLUMN     "commitKind" TEXT;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502112732_add_retention_ttl_fields
-- ───────────────────────────────────────────────────────────────────────
-- AlterTable
ALTER TABLE "organization_settings" ADD COLUMN     "retainMatchDecisionLogDays" INTEGER,
ADD COLUMN     "retainRepoChangeEventDays" INTEGER,
ADD COLUMN     "retainSourceFetchAuditDays" INTEGER,
ADD COLUMN     "retainTrailEventDays" INTEGER;

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502151351_drop_freshness_score_related_commits
-- ───────────────────────────────────────────────────────────────────────
/*
  Warnings:

  - You are about to drop the column `relatedCommits` on the `freshness_scores` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "freshness_scores" DROP COLUMN "relatedCommits";

-- ───────────────────────────────────────────────────────────────────────
-- ── 20260502154407_add_retention_sweep_runs
-- ───────────────────────────────────────────────────────────────────────
-- CreateTable
CREATE TABLE "retention_sweep_runs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "repoChangeEventDeleted" INTEGER NOT NULL DEFAULT 0,
    "trailEventDeleted" INTEGER NOT NULL DEFAULT 0,
    "sourceFetchAuditDeleted" INTEGER NOT NULL DEFAULT 0,
    "matchDecisionLogDeleted" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,

    CONSTRAINT "retention_sweep_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "retention_sweep_runs_orgId_startedAt_idx" ON "retention_sweep_runs"("orgId", "startedAt");

-- AddForeignKey
ALTER TABLE "retention_sweep_runs" ADD CONSTRAINT "retention_sweep_runs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

