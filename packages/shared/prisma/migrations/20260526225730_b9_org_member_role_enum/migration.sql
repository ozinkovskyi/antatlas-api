-- B9 — migrate `organization_members.role` from free-text String to OrgMemberRole enum.
-- Per ADR-002 (`tasks/adr-002-role-model.md`):
--   "owner"  → Owner   (existing creator backfill from A1 migration)
--   "member" → Viewer  (conservative: read-only by default; Approver requires explicit promotion)
--   any other value → Viewer (defense-in-depth; A1's Zod guard already prevents junk, this is belt+suspenders)
--
-- Prisma's auto-generated SQL DROPs and re-creates the column — that destroys
-- existing role data. We use ALTER COLUMN ... USING to cast in place with a
-- CASE expression mapping old strings to new enum values.

-- CreateEnum
CREATE TYPE "OrgMemberRole" AS ENUM ('Owner', 'Approver', 'Viewer');

-- AlterTable: in-place cast preserving existing role values
ALTER TABLE "organization_members"
  ALTER COLUMN "role" DROP DEFAULT;

ALTER TABLE "organization_members"
  ALTER COLUMN "role" TYPE "OrgMemberRole"
  USING (
    CASE "role"
      WHEN 'owner'  THEN 'Owner'::"OrgMemberRole"
      WHEN 'member' THEN 'Viewer'::"OrgMemberRole"
      ELSE 'Viewer'::"OrgMemberRole"
    END
  );

ALTER TABLE "organization_members"
  ALTER COLUMN "role" SET DEFAULT 'Viewer'::"OrgMemberRole";
