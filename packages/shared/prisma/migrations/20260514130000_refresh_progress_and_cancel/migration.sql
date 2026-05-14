-- P1 refresh: per-stage progress + cancel (2026-05-14).
-- See antatlas-api/docs/backlog/refresh-progress-and-cancel.md
ALTER TABLE "confluence_connections" ADD COLUMN "syncPageTotal" INTEGER;
ALTER TABLE "confluence_connections" ADD COLUMN "syncPageProcessed" INTEGER;
ALTER TABLE "confluence_connections" ADD COLUMN "syncCancelRequestedAt" TIMESTAMP(3);
