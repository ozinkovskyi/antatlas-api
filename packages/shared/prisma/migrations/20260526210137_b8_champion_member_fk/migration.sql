-- AddForeignKey
ALTER TABLE "champions" ADD CONSTRAINT "champions_orgId_clerkUserId_fkey" FOREIGN KEY ("orgId", "clerkUserId") REFERENCES "organization_members"("orgId", "clerkUserId") ON DELETE CASCADE ON UPDATE CASCADE;

