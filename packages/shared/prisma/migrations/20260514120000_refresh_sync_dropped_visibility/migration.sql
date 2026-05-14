-- P0 fix (2026-05-14): make silent lock-busy drops visible.
-- See antatlas-api/docs/backlog/refresh-silent-drop-visibility.md
ALTER TABLE "confluence_connections" ADD COLUMN "syncDroppedAt" TIMESTAMP(3);
ALTER TABLE "confluence_connections" ADD COLUMN "syncDroppedReason" TEXT;
