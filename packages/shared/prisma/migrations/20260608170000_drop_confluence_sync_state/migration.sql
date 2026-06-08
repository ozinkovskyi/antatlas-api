-- ATL-058 — sync_jobs row is canonical (ADR-006); drop denormalised columns.
ALTER TABLE "confluence_connections"
  DROP COLUMN "syncStage",
  DROP COLUMN "syncStartedAt",
  DROP COLUMN "syncFinishedAt",
  DROP COLUMN "syncError",
  DROP COLUMN "syncErrorSummary",
  DROP COLUMN "syncCancelRequestedAt",
  DROP COLUMN "syncDroppedAt",
  DROP COLUMN "syncDroppedReason";
