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
