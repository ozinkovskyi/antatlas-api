-- DropIndex
DROP INDEX "organization_members_clerkUserId_idx";

-- AlterTable
ALTER TABLE "organization_members" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "organization_members_clerkUserId_deactivatedAt_idx" ON "organization_members"("clerkUserId", "deactivatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_createdByClerkUserId_key" ON "organizations"("createdByClerkUserId");

