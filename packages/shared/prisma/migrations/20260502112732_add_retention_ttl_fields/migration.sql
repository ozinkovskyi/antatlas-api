-- AlterTable
ALTER TABLE "organization_settings" ADD COLUMN     "retainMatchDecisionLogDays" INTEGER,
ADD COLUMN     "retainRepoChangeEventDays" INTEGER,
ADD COLUMN     "retainSourceFetchAuditDays" INTEGER,
ADD COLUMN     "retainTrailEventDays" INTEGER;
