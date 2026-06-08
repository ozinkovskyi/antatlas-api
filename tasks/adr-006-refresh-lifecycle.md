# ADR-006: `RefreshLifecycle` aggregate is the single owner of refresh chain state

**Status:** Accepted
**Date:** 2026-06-08
**Decision driver:** Three "Refresh hangs forever" incidents in one day (2026-06-08) revealed four disagreeing sources of truth about whether a refresh chain is active. Today's watchdog patch (`runReaperLoop` + Cancel-route reconciliation) bounds the blast radius to ~6 minutes but does not fix the architectural fragmentation. The cancel route is already 65+ lines of defensive logic in a 1500+ line `freshness.ts` — the next race condition will add the next defensive check. Pre-pilot (ATL-002 First Contact, Jun 22) is the last moment to ship the structural fix without doing it under customer fire.

---

## Context

Today the question "is a refresh chain active for org X?" has four answers, written by five files, read by three callsites:

| Source of truth | Where it lives | Who writes | Who reads |
|---|---|---|---|
| `SyncJob.status` | `sync_jobs` row | API on click + workers on finish | UI via `/api/v1/github/last-sync` |
| `ConfluenceConnection.{syncStage, syncStartedAt, syncFinishedAt, syncError, syncErrorSummary, syncCancelRequestedAt, syncDroppedAt, syncDroppedReason}` | Denormalised columns | `freshness.ts` route (API) + `ingestConfluence.ts` + `linkDocsToCode.ts` + `computeFreshness.ts` (workers) + `reapStuckSyncs.ts` (reaper) | UI via `/api/v1/confluence/status` |
| BullMQ queue state (`wait/active/completed/failed/delayed`) | Redis | `enqueue()` + workers | (nobody — invisible) |
| Postgres advisory lock | `pg_advisory_lock` | `runWithOrgLock` at worker runtime | (nobody — invisible) |

Every incident this week was divergence between these. Concrete examples:

- **2026-06-08 13:42** — API created `sync_jobs` row; `enqueue()` silently hit BullMQ jobId dedup against a completed job; worker never ran; row stuck `active progress=0`; UI showed "Refreshing 31m 6s". Root cause: BullMQ dedup is invisible to all four sources.
- **2026-06-08 14:24** — Worker chain completed at 14:24:15; user clicked Cancel at 14:24:46; `syncCancelRequestedAt` set on a dead chain; no worker to read the signal; UI pinned in "Cancelling…" forever. Root cause: cancel signal target ≠ canonical "is active" source.
- **2026-06-08 15:24** — API created `sync_jobs` + flipped `ConfluenceConnection.syncStage="ingesting"`; second click within 60s blocked by BullMQ dedup window; row stuck. Root cause: `removeOnComplete.age` is not a TTL — dedup check happens before cleanup.

The cancel route (`packages/api/src/routes/freshness.ts:1029-1093`) reflects this fragmentation: 65 lines of defensive guards across multiple sources, each guard added in reaction to a different incident.

Three placement options for the fix:

1. **Tighten reapers + add more defensive checks per source.** Today's watchdog patch. Cycle repeats.
2. **Move all writes to the worker.** Rejected: API needs to return 202 + `syncJobId` synchronously so the UI can begin polling.
3. **Introduce a `RefreshLifecycle` aggregate that owns all transitions, backed by a single canonical source (`sync_jobs`).** Subject of this ADR.

This decision must land before ATL-053 implementation tasks (ATL-055..058) begin. The order of source-of-truth ownership defines the schema migration, the API/worker callsite shapes, and the reaper redesign — getting it wrong means three follow-up refactors.

---

## Decision

**`sync_jobs` row is the single canonical source of truth for refresh chain state. Every other state representation (`ConfluenceConnection.sync*` columns, BullMQ queue state, advisory lock) is derived or out-of-band. All transitions go through `RefreshLifecycle` aggregate methods (`start`, `cancel`, `advance`, `finish`, `reconcile`, `getStatus`). No direct `prisma.confluenceConnection.update({data:{syncStage:...}})` call exists anywhere in the codebase after ATL-058 lands.**

### Specifics

1. **Aggregate surface (locked here):**
   ```ts
   class RefreshLifecycle {
     start(ctx: StartContext): Promise<StartResult>;
     cancel(orgId: string): Promise<CancelOutcome>;
     advance(syncJobId: string, stage: Stage, progress?: number): Promise<void>;
     finish(syncJobId: string, terminal: "done" | "cancelled" | "failed", error?: string): Promise<void>;
     reconcile(opts?: ReconcileOptions): Promise<{ reaped: number }>;
     getStatus(orgId: string): Promise<ChainStatus>;
   }
   ```
   See [[ATL-055-task-build-refresh-lifecycle-module]] DoD for the full type signatures.

2. **Schema evolution:**
   - `SyncJob` gains two columns: `stage String? @default("idle")` and `cancelRequestedAt DateTime?` (ATL-055).
   - `ConfluenceConnection.{syncStage, syncStartedAt, syncFinishedAt, syncError, syncErrorSummary, syncCancelRequestedAt, syncDroppedAt, syncDroppedReason}` — 8 columns dropped (ATL-058) via expand→migrate→contract.

3. **Reader-side change:** the existing `/api/v1/confluence/status` + `/api/v1/github/last-sync` endpoints continue to return the same JSON shape (UI unchanged) — the shape is now assembled from `RefreshLifecycle.getStatus()` instead of reading the dropped columns directly.

4. **Writer-side change:** all 8+ API callsites + 3 worker handlers + reaper become callers of `RefreshLifecycle` methods. The aggregate's body is the ONLY code reading or writing the canonical row.

5. **BullMQ silent-dedup detection.** When `RefreshLifecycle.start()` calls `enqueue()` and the returned `Job.finishedOn !== null` (BullMQ silently returned a completed job stub instead of enqueueing fresh work), throw `EnqueueDedupHitError`. Routes propagate this as 500 with structured log — the failure becomes loud rather than blackhole.

6. **Cancel semantics formalize today's watchdog patch.** `cancel(orgId)` returns a tagged union:
   - `cancel_requested` — signal set on a live chain
   - `already_requested` — idempotent re-call
   - `reconciled` — zombie chain (active row with no live BullMQ work) cleared synchronously
   - `noop_no_chain` — idle, nothing to cancel

7. **Reaper collapses into the aggregate.** `reapStuckSyncs` + `reapStuckSyncJobs` (~100 lines today) become a single thin wrapper around `RefreshLifecycle.reconcile()`. `runReaperLoop` invokes the aggregate directly.

8. **Migration order (locked):** ADR-006 → ATL-055 (build module + add columns, no callers) → ATL-056 (API routes migrate) → ATL-057 (workers migrate) → ATL-058 (drop columns + reaper collapses). Each step independently keeps behavior unchanged — partial deploy is safe.

---

## Consequences

### Positive

- **One canonical writer eliminates the divergence class.** Five files writing the same logical state collapse to one module. The next race condition has nowhere to add a sixth source.
- **Cancel route shrinks from 65 to ≤10 lines** (proven via diff in ATL-056 commit). Defensive logic moves into the aggregate where it belongs and is unit-testable.
- **`freshness.ts` loses ~150 LOC** (TTL-takeover SQL, defensive guards, audit interleavings) — the file becomes maintainable again.
- **BullMQ silent dedup becomes a loud failure.** Today's 3 incidents would have surfaced as 500 + structured log line instead of "Refresh hangs forever" UX.
- **Reaper behaviour stays the same** but lives in one place. `runReaperLoop`'s 60s cadence + 5min threshold are preserved (today's watchdog patch becomes the official behaviour).
- **Schema honesty.** Dropping 8 redundant denormalised columns means `ConfluenceConnection` represents only the connection (OAuth tokens, scopes, ids) — not also a parallel state machine.
- **Side-channel jobs stay safe.** Targeted page-edit `linkDocsToCode` / `computeFreshness` invocations (Confluence webhook triggered) carry no `syncJobId`; `wrapWithLifecycle` skips lifecycle entirely. The aggregate's contract is opt-in via row id, not implicit on every job.

### Negative

- **Multi-step migration with destructive end.** ATL-058 drops 8 columns. Reversible via the migration-1 view, but `pg_dump` snapshot required pre-deploy. Schedule during low-traffic window per [[feedback_schema_migration_discipline]].
- **`runWithOrgLock` lock-acquisition logic must be extracted** to `packages/shared/src/locks/orgLock.ts` so the API-side aggregate can use it without dragging BullMQ into shared. Worker-side helper keeps its existing surface; the move is narrow (~30 LOC).
- **Test mocks restructure.** The ~6-10 route tests that mock `prisma.syncJob.findFirst` / `prisma.confluenceConnection.update` migrate to mocking `RefreshLifecycle`. Net test count near-flat; structure changes.
- **External BI / analytics consumers** of `confluence_connections.syncStage` get a 1-release window via `confluence_sync_state_v` view (migration 1) before columns drop. Confirm zero consumers before dropping the view in a follow-up.

### Neutral

- **No UI change.** Response shapes for `/api/v1/confluence/status` and `/api/v1/github/last-sync` are preserved during migration; UI continues polling unaware. This is deliberate — a UI rewrite would balloon scope.
- **Polling stays polling.** The SSE/WebSocket migration is a separate concern ([[ATL-053]] Notes: out of scope). The aggregate doesn't preclude or accelerate that change; it just makes the polled endpoint correct.

---

## Alternatives rejected

### Alternative A: Keep 4 sources, sync them on every write (rejected)

**Why rejected:** Still 4 sources, just more sync code. Doesn't eliminate the divergence class — every new code path needs to remember to write all 4. The "we'll keep them in sync manually" approach has a known failure mode that today's incident already demonstrated three times. Adding more sync code = adding more places it can be forgotten.

### Alternative B: Move ALL writes to the worker, including row creation (rejected)

**Why rejected:** Breaks the API/UI contract. Today the API returns 202 + `syncJobId` synchronously, and the UI begins polling immediately. Worker-only ownership means the sync_jobs row doesn't exist until the worker picks up the job — a window where the UI polls "no active sync" while the click is still en route to BullMQ. Race condition turns into a UX bug instead of a state bug.

### Alternative C: Event sourcing — chain state derived from an immutable event log (rejected)

**Why rejected:** Overkill for current scale. The aggregate has 6 transitions and finite state; event sourcing is the right answer at 10× this complexity (full audit trail, replay debugging, fork/merge semantics). Adopting now adds machinery (event tables, projections, snapshots) without solving a problem we have. Revisit if we need full audit replay for compliance — likely Y3+.

### Alternative D: External state-machine library (XState, etc.) (rejected)

**Why rejected:** Six states + six transitions isn't enough to justify a dependency. Hand-rolled aggregate is ~150 LOC and stays auditable. XState's runtime + tooling adds bundle weight and an extra concept to teach future contributors for marginal benefit. The "state machine" framing IS valuable; the library is not.

---

## Compliance / multi-tenancy impact

| Question | This decision (single aggregate) | Today's fragmentation |
|---|---|---|
| Can we audit every refresh state transition with one log call? | Yes — aggregate emits structured logs at every transition | No — 5 writers each have their own log shape |
| Is `orgId` checked at every write? | Yes — aggregate methods take `orgId` as required first argument | Partial — some `update` calls take `where: {id}` without re-asserting orgId |
| Can a cross-tenant probe write to the wrong org's row? | No — aggregate's `start()` validates org existence + scope; future ATL-060 adds `regionId` validation | Possible bug surface — direct Prisma writes don't always re-check |
| Where does cancel idempotency live? | Aggregate `cancel()` method — 1 implementation, unit-tested | Route handler — re-implemented per surface, drift risk |
| Is the read shape stable for the UI? | Yes — `getStatus()` shape is the contract; aggregate version-bumps if it changes | No — UI couples to denormalised columns; migration churn breaks UI silently |

Aligns with [[feedback_multi_tenancy_invariants]] (orgId required at every method) and [[feedback_observability_baseline]] (structured logs at every transition).

---

## Implementation

The aggregate ships in 5 sequential tasks (see [[ATL-053-story-refresh-lifecycle-aggregate]] for cascade):

| Task | Scope | Risk |
|---|---|---|
| [[ATL-054-task-adr-refresh-lifecycle-design]] | This ADR (done as it lands) | None |
| [[ATL-055-task-build-refresh-lifecycle-module]] | Build module + add 2 sync_jobs columns; no callers | Low — additive |
| [[ATL-056-task-migrate-api-routes-to-aggregate]] | 8 API routes migrate; cancel shrinks 65→≤10 | Medium — response shape preserved via test |
| [[ATL-057-task-migrate-worker-writers-to-aggregate]] | 3 worker handlers + `wrapWithLifecycle` helper | High — workers are load-bearing |
| [[ATL-058-task-schema-contract-sync-stage-columns]] | Drop 8 columns; reaper collapses into aggregate | High — destructive, reversible via view |

Each task PR keeps behaviour unchanged; partial deploy is safe. Today's `runReaperLoop` watchdog (`packages/shared/src/sync/reapStuckSyncs.ts`) protects the migration window — if any PR ships a regression, the reaper auto-recovers stuck state within ~6 minutes while the fix lands.

---

## References

- Watchdog patch this supersedes: `packages/shared/src/sync/reapStuckSyncs.ts` (`runReaperLoop`)
- Today's incident chronology: `packages/api/src/routes/freshness.ts:1029-1093` (cancel route — to be slimmed)
- Prior chain redesign: `~/Obsidian/antatlas/architecture/project_engine_redesign_diagrams.md`
- Schema migration discipline: `~/Obsidian/antatlas/process/feedback_schema_migration_discipline.md`
- Async-job correctness rule: `~/Obsidian/antatlas/process/feedback_async_job_correctness.md`
- Observability baseline: `~/Obsidian/antatlas/process/feedback_observability_baseline.md`
- Multi-tenancy invariants: `~/Obsidian/antatlas/process/feedback_multi_tenancy_invariants.md`
- Multi-region successor: [[ATL-059-story-multi-region-refresh-readiness]]
