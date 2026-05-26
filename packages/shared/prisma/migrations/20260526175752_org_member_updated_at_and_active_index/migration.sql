-- AlterTable: add updatedAt with backfill from joinedAt so existing rows
-- have a sane initial value. Prisma's @updatedAt only auto-fills on writes,
-- so we set a server default for the column's lifetime and seed existing
-- rows in the same statement.
ALTER TABLE "organization_members"
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "organization_members" SET "updatedAt" = "joinedAt" WHERE "updatedAt" >= "joinedAt";

-- CreateIndex
CREATE INDEX "organization_members_orgId_deactivatedAt_idx" ON "organization_members"("orgId", "deactivatedAt");
