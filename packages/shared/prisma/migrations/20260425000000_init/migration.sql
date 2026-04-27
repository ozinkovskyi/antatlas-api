-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clerkOrgId" TEXT,
    "createdByClerkUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_connections" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "installationId" BIGINT NOT NULL,
    "accountLogin" TEXT NOT NULL,
    "accountType" TEXT NOT NULL,
    "permissions" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repositories" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "githubRepoId" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "defaultBranch" TEXT NOT NULL DEFAULT 'main',
    "language" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "extension" TEXT,
    "contentHash" TEXT,
    "lastCommitDate" TIMESTAMP(3),
    "lastCommitSha" TEXT,
    "lastCommitAuthor" TEXT,
    "sizeBytes" INTEGER,
    "isDoc" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dependencies" (
    "id" TEXT NOT NULL,
    "sourceFileId" TEXT NOT NULL,
    "targetFileId" TEXT NOT NULL,
    "dependencyType" TEXT NOT NULL,
    "rawImportPath" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dependencies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "confluence_connections" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "cloudId" TEXT NOT NULL,
    "siteUrl" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "scopes" TEXT[],
    "lastSyncedAt" TIMESTAMP(3),
    "syncStage" TEXT NOT NULL DEFAULT 'idle',
    "syncStartedAt" TIMESTAMP(3),
    "syncFinishedAt" TIMESTAMP(3),
    "syncError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "confluence_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "confluence_spaces" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "confluenceSpaceId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "confluence_spaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "confluence_pages" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "confluencePageId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "contentHash" TEXT,
    "content" TEXT,
    "lastUpdatedAt" TIMESTAMP(3),
    "lastUpdatedBy" TEXT,
    "parentPageId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'current',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "confluence_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doc_code_refs" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "fileId" TEXT,
    "repoId" TEXT,
    "refType" TEXT NOT NULL,
    "refValue" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doc_code_refs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "freshness_scores" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "score" TEXT NOT NULL,
    "staleDays" INTEGER NOT NULL,
    "codeLastChangedAt" TIMESTAMP(3),
    "docLastUpdatedAt" TIMESTAMP(3),
    "relatedCommits" JSONB,
    "changeSummary" TEXT,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "freshness_scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_nodes" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "repoId" TEXT,
    "basePath" TEXT,
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "healthScore" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_edges" (
    "id" TEXT NOT NULL,
    "sourceNodeId" TEXT NOT NULL,
    "targetNodeId" TEXT NOT NULL,
    "edgeType" TEXT NOT NULL,
    "weight" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "service_edges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trail_events" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "prTitle" TEXT NOT NULL,
    "prAuthor" TEXT NOT NULL,
    "prMergedAt" TIMESTAMP(3) NOT NULL,
    "changedFiles" JSONB NOT NULL,
    "affectedServices" JSONB NOT NULL,
    "affectedDocs" JSONB NOT NULL,
    "blastRadius" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trail_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_jobs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "repoId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "sync_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "champions" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "clerkUserId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "email" TEXT,
    "serviceName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "champions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "slack_connections" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "webhookUrl" TEXT NOT NULL,
    "channelName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "slack_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doc_generations" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "serviceNodeId" TEXT,
    "repoId" TEXT,
    "confluencePageId" TEXT,
    "spaceId" TEXT,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "generatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doc_generations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_clerkOrgId_key" ON "organizations"("clerkOrgId");

-- CreateIndex
CREATE UNIQUE INDEX "github_connections_orgId_key" ON "github_connections"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_orgId_githubRepoId_key" ON "repositories"("orgId", "githubRepoId");

-- CreateIndex
CREATE INDEX "files_repoId_idx" ON "files"("repoId");

-- CreateIndex
CREATE INDEX "files_extension_idx" ON "files"("extension");

-- CreateIndex
CREATE UNIQUE INDEX "files_repoId_path_key" ON "files"("repoId", "path");

-- CreateIndex
CREATE UNIQUE INDEX "dependencies_sourceFileId_targetFileId_dependencyType_key" ON "dependencies"("sourceFileId", "targetFileId", "dependencyType");

-- CreateIndex
CREATE UNIQUE INDEX "confluence_connections_orgId_key" ON "confluence_connections"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "confluence_spaces_orgId_confluenceSpaceId_key" ON "confluence_spaces"("orgId", "confluenceSpaceId");

-- CreateIndex
CREATE INDEX "confluence_pages_spaceId_idx" ON "confluence_pages"("spaceId");

-- CreateIndex
CREATE UNIQUE INDEX "confluence_pages_spaceId_confluencePageId_key" ON "confluence_pages"("spaceId", "confluencePageId");

-- CreateIndex
CREATE INDEX "doc_code_refs_pageId_idx" ON "doc_code_refs"("pageId");

-- CreateIndex
CREATE INDEX "doc_code_refs_fileId_idx" ON "doc_code_refs"("fileId");

-- CreateIndex
CREATE UNIQUE INDEX "doc_code_refs_pageId_refType_refValue_key" ON "doc_code_refs"("pageId", "refType", "refValue");

-- CreateIndex
CREATE INDEX "freshness_scores_orgId_idx" ON "freshness_scores"("orgId");

-- CreateIndex
CREATE INDEX "freshness_scores_pageId_idx" ON "freshness_scores"("pageId");

-- CreateIndex
CREATE INDEX "freshness_scores_score_idx" ON "freshness_scores"("score");

-- CreateIndex
CREATE UNIQUE INDEX "service_nodes_orgId_name_key" ON "service_nodes"("orgId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "service_edges_sourceNodeId_targetNodeId_edgeType_key" ON "service_edges"("sourceNodeId", "targetNodeId", "edgeType");

-- CreateIndex
CREATE INDEX "trail_events_orgId_idx" ON "trail_events"("orgId");

-- CreateIndex
CREATE INDEX "trail_events_repoId_idx" ON "trail_events"("repoId");

-- CreateIndex
CREATE INDEX "trail_events_prMergedAt_idx" ON "trail_events"("prMergedAt");

-- CreateIndex
CREATE INDEX "sync_jobs_orgId_status_idx" ON "sync_jobs"("orgId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "champions_orgId_clerkUserId_serviceName_key" ON "champions"("orgId", "clerkUserId", "serviceName");

-- CreateIndex
CREATE UNIQUE INDEX "slack_connections_orgId_key" ON "slack_connections"("orgId");

-- CreateIndex
CREATE INDEX "doc_generations_orgId_status_idx" ON "doc_generations"("orgId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "doc_generations_orgId_title_key" ON "doc_generations"("orgId", "title");

-- AddForeignKey
ALTER TABLE "github_connections" ADD CONSTRAINT "github_connections_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_sourceFileId_fkey" FOREIGN KEY ("sourceFileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_targetFileId_fkey" FOREIGN KEY ("targetFileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "confluence_connections" ADD CONSTRAINT "confluence_connections_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "confluence_spaces" ADD CONSTRAINT "confluence_spaces_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "confluence_pages" ADD CONSTRAINT "confluence_pages_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "confluence_spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_code_refs" ADD CONSTRAINT "doc_code_refs_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "confluence_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_code_refs" ADD CONSTRAINT "doc_code_refs_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freshness_scores" ADD CONSTRAINT "freshness_scores_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freshness_scores" ADD CONSTRAINT "freshness_scores_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "confluence_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_edges" ADD CONSTRAINT "service_edges_sourceNodeId_fkey" FOREIGN KEY ("sourceNodeId") REFERENCES "service_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_edges" ADD CONSTRAINT "service_edges_targetNodeId_fkey" FOREIGN KEY ("targetNodeId") REFERENCES "service_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trail_events" ADD CONSTRAINT "trail_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trail_events" ADD CONSTRAINT "trail_events_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_jobs" ADD CONSTRAINT "sync_jobs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "champions" ADD CONSTRAINT "champions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slack_connections" ADD CONSTRAINT "slack_connections_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doc_generations" ADD CONSTRAINT "doc_generations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

