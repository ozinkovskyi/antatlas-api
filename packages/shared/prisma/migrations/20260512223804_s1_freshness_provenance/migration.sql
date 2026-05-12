-- S1 sprint — freshness provenance schema:
--   • S1.1 RepoChangeEvent.commitHeadline (trimmed headline, ≤200 chars by writer)
--   • S1.2 DocUpdateProposal.relatedCommits → relatedEventIds String[]
--   • S1.3 New doc_freshness_state_transitions table for accurate "stale since"
--   • S1.4 SpecChangeType.endpoint_renamed (rename heuristic target)
--
-- Bundle reason: see plan — "single PR so Prisma client only regenerates once".

-- ============================================================================
-- S1.4 — extend enum first. ALTER TYPE ... ADD VALUE cannot run in the same
-- transaction as DML that uses the new value, so add the value here before
-- any subsequent statement potentially references it.
-- ============================================================================
ALTER TYPE "SpecChangeType" ADD VALUE 'endpoint_renamed' AFTER 'endpoint_removed';

-- ============================================================================
-- S1.1 — RepoChangeEvent.commitHeadline (nullable, no backfill).
-- ============================================================================
ALTER TABLE "repo_change_events"
  ADD COLUMN "commitHeadline" TEXT;

-- ============================================================================
-- S1.2 — DocUpdateProposal: drop relatedCommits (JSON snapshot), add
-- relatedEventIds (pointer array into RepoChangeEvent.id). The proposal now
-- stores references; UI joins to surface commit metadata.
-- ============================================================================
ALTER TABLE "doc_update_proposals"
  DROP COLUMN "relatedCommits";

ALTER TABLE "doc_update_proposals"
  ADD COLUMN "relatedEventIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- ============================================================================
-- S1.3 — DocFreshnessStateTransition append-only log.
-- transitionedAt indices are DESC because the dashboard sorts newest-first;
-- pre-sorted index avoids a sort step on the read path.
-- ============================================================================
CREATE TABLE "doc_freshness_state_transitions" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "docSourceId" TEXT NOT NULL,
    "fromState" "FreshnessState",
    "toState" "FreshnessState" NOT NULL,
    "transitionedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "triggerEventId" TEXT,
    "triggerSignalId" TEXT,

    CONSTRAINT "doc_freshness_state_transitions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "doc_freshness_state_transitions_orgId_docSourceId_transitio_idx"
  ON "doc_freshness_state_transitions" ("orgId", "docSourceId", "transitionedAt" DESC);

CREATE INDEX "doc_freshness_state_transitions_orgId_toState_transitionedA_idx"
  ON "doc_freshness_state_transitions" ("orgId", "toState", "transitionedAt" DESC);

ALTER TABLE "doc_freshness_state_transitions"
  ADD CONSTRAINT "doc_freshness_state_transitions_orgId_fkey"
  FOREIGN KEY ("orgId") REFERENCES "organizations"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "doc_freshness_state_transitions"
  ADD CONSTRAINT "doc_freshness_state_transitions_docSourceId_fkey"
  FOREIGN KEY ("docSourceId") REFERENCES "doc_sources"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
