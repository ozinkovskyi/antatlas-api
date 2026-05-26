-- CreateTable
CREATE TABLE "org_audit_events" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "org_audit_events_orgId_createdAt_idx" ON "org_audit_events"("orgId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "org_audit_events_userId_idx" ON "org_audit_events"("userId");

-- AddForeignKey
ALTER TABLE "org_audit_events" ADD CONSTRAINT "org_audit_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

