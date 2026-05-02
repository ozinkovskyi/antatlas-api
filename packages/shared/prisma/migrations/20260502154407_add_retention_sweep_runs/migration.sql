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
