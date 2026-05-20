-- CreateTable
CREATE TABLE "repo_codeowners" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "pattern" TEXT NOT NULL,
    "owners" TEXT[],
    "ruleOrder" INTEGER NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repo_codeowners_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "repo_codeowners_repoId_idx" ON "repo_codeowners"("repoId");

-- CreateIndex
CREATE UNIQUE INDEX "repo_codeowners_repoId_ruleOrder_key" ON "repo_codeowners"("repoId", "ruleOrder");

-- AddForeignKey
ALTER TABLE "repo_codeowners" ADD CONSTRAINT "repo_codeowners_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_codeowners" ADD CONSTRAINT "repo_codeowners_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
