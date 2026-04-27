-- CreateEnum
CREATE TYPE "DocProvider" AS ENUM ('confluence', 'notion', 'gitbook', 'markdown', 'backstage', 'google_docs');

-- AlterTable
ALTER TABLE "confluence_pages" ADD COLUMN     "docSourceId" TEXT;

-- CreateTable
CREATE TABLE "doc_sources" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "provider" "DocProvider" NOT NULL,
    "externalId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT,
    "spaceId" TEXT,
    "spaceName" TEXT,
    "contentHash" TEXT,
    "lastModifiedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doc_sources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "doc_sources_orgId_provider_idx" ON "doc_sources"("orgId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "doc_sources_orgId_provider_externalId_key" ON "doc_sources"("orgId", "provider", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "confluence_pages_docSourceId_key" ON "confluence_pages"("docSourceId");

-- AddForeignKey
ALTER TABLE "doc_sources" ADD CONSTRAINT "doc_sources_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "confluence_pages" ADD CONSTRAINT "confluence_pages_docSourceId_fkey" FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;

