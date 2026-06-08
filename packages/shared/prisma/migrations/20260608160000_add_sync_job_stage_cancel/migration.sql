-- ATL-055 — add stage + cancelRequestedAt columns to sync_jobs.
-- Per ADR-006, sync_jobs becomes the single canonical source of truth
-- for refresh chain state; these two columns absorb fields that
-- currently live as denormalised mirrors on confluence_connections
-- (syncStage, syncCancelRequestedAt). ATL-058 drops the redundants.
--
-- Generated manually (not via `prisma migrate dev`) because schema
-- migrations are gated by the project's migration-discipline rule.
-- Apply via:
--   psql $DATABASE_URL -f packages/shared/prisma/migrations/20260608160000_add_sync_job_stage_cancel/migration.sql
-- Then sync prisma's migrations table:
--   pnpm --filter @antatlas/shared exec prisma migrate resolve --applied 20260608160000_add_sync_job_stage_cancel

ALTER TABLE "sync_jobs"
  ADD COLUMN "stage" TEXT,
  ADD COLUMN "cancelRequestedAt" TIMESTAMP(3);

-- Partial unique index — makes RefreshLifecycle.start() atomic.
-- Concurrent claims for the same (orgId, scope) race at INSERT; the
-- loser sees PrismaClientKnownRequestError P2002 → wraps as
-- AlreadyRunningError carrying the winner's id.
--
-- Production deploy note: if any existing rows violate the constraint
-- (multiple status='active' rows for the same orgId+scope), the index
-- creation will fail. Run this first to surface duplicates:
--   SELECT org_id, scope, COUNT(*)
--   FROM sync_jobs
--   WHERE status = 'active'
--   GROUP BY org_id, scope
--   HAVING COUNT(*) > 1;
-- Resolve by marking older duplicates as 'failed' before applying.
CREATE UNIQUE INDEX "uq_sync_jobs_active_per_org_scope"
  ON "sync_jobs" ("orgId", "scope")
  WHERE "status" = 'active';
