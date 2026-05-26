-- CreateTable
CREATE TABLE "organization_members" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "clerkUserId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deactivatedAt" TIMESTAMP(3),

    CONSTRAINT "organization_members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "organization_members_clerkUserId_idx" ON "organization_members"("clerkUserId");

-- CreateIndex
CREATE UNIQUE INDEX "organization_members_orgId_clerkUserId_key" ON "organization_members"("orgId", "clerkUserId");

-- AddForeignKey
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every existing org gets its creator as the founding "owner" member.
-- Idempotent via ON CONFLICT — re-running the migration on a partially-seeded
-- DB is a no-op. gen_random_uuid() requires pgcrypto, which Prisma ships in
-- this DB already (used by other models' @default(uuid())).
INSERT INTO "organization_members" ("id", "orgId", "clerkUserId", "role", "joinedAt")
SELECT gen_random_uuid(), "id", "createdByClerkUserId", 'owner', "createdAt"
FROM "organizations"
ON CONFLICT ("orgId", "clerkUserId") DO NOTHING;
