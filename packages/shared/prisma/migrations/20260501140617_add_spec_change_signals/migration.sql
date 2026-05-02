-- CreateEnum
CREATE TYPE "SpecChangeType" AS ENUM ('endpoint_added', 'endpoint_removed', 'param_added', 'param_removed', 'param_required_added', 'response_shape_changed', 'schema_field_added', 'schema_field_removed', 'schema_field_type_changed', 'auth_requirement_changed');

-- CreateTable
CREATE TABLE "spec_change_signals" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "specId" TEXT NOT NULL,
    "changeType" "SpecChangeType" NOT NULL,
    "pointer" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_change_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_specId_idx" ON "spec_change_signals"("orgId", "specId");

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_changeType_idx" ON "spec_change_signals"("orgId", "changeType");

-- CreateIndex
CREATE INDEX "spec_change_signals_orgId_eventId_idx" ON "spec_change_signals"("orgId", "eventId");

-- AddForeignKey
ALTER TABLE "spec_change_signals" ADD CONSTRAINT "spec_change_signals_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "repo_change_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spec_change_signals" ADD CONSTRAINT "spec_change_signals_specId_fkey" FOREIGN KEY ("specId") REFERENCES "specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
