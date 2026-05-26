# Drafter — per-proposal lock granularity (was org-wide)

**Status:** Backlog — P1 perf (throughput).
**Effort estimate:** 3-5d.
**Depends on:** `lock-backoff-jitter.md` (shipped — verify retry budget before starting).

---

## The finding

`packages/worker/src/index.ts:200-212` dispatches both `GENERATE_DOC_UPDATE_DRAFT` and `WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE` under the same scope:

```ts
if (job.name === JOBS.GENERATE_DOC_UPDATE_DRAFT) {
  return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job, () => processProposalDraft(...));
}
if (job.name === JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE) {
  return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job, () => processWriteProposalDraft(...));
}
```

`PROPOSAL_PIPELINE_SCOPE` (from `runWithOrgLock.ts`) keys on `(orgId, scope)`. With worker concurrency=3 on `LLM_ANALYSIS`, three drafter jobs for the SAME org queue up behind a single Redis lock → effective concurrency=1 per org. The other two slots burn through their lock-busy retry budget (`runWithOrgLock.ts:52-55`, 8 retries over ~5.25 min with backoff+jitter) and either land much later or get re-enqueued.

For an org that just had a big repo push and freshness flagged 30 drifted docs (`computeFreshness.ts:619,670` fires one drafter per page), the batch runs 30× sequentially. At 60s/draft typical Sonnet wall-time, that's ~30 min instead of the ~10 min worker-concurrency=3 would allow.

The org-wide lock exists for a real reason — see `generateDocUpdateDraft.ts:25-29`:

> Supersede rule — when a proposal that already has a drafted body sees new BREAKING signals OR >50% evidence change OR is >14 days old with new transitions, the drafter should mark it `superseded` and create a new proposal.

So drafter↔writeback on the *same proposal* MUST serialize. But drafter-A and drafter-B on *different* proposals in the same org touch disjoint `DocUpdateProposal.id` rows and are race-safe.

## Proposed fix

Add a sub-key parameter to `runWithOrgLock`. The org-wide scope stays the same default; opt-in finer granularity per call site.

### 1. Plumb `subKey` through 4 functions

Today the Redis lock key is `orglock:{scope}:{orgId}` (set in `orgLock.ts` ~line 46). Change to `orglock:{scope}:{orgId}` when `subKey` is undefined (preserve today's behavior) or `orglock:{scope}:{orgId}:{subKey}` when set. `subKey` must thread through:

1. **`runWithOrgLock`** (`runWithOrgLock.ts:100-103`) — extend `RunWithOrgLockOptions` (the actual signature is options-object, NOT positional) with `subKey?: string`.
2. **`withOrgLock`** (`orgLock.ts`) — accept the optional 4th arg.
3. **`acquireOrgLock`** — fold `subKey` into the lock-key construction.
4. **`releaseOrgLock`** — same lock-key construction (so release lands on the right key).

Sketch of the options surface:

```ts
// runWithOrgLock.ts (extend existing RunWithOrgLockOptions)
export interface RunWithOrgLockOptions {
  scope: string;
  job: Job<{ orgId?: string; _lockBusyRetries?: number }>;
  queueByName: Record<string, Queue>;
  onDropped?: (reason: string) => Promise<void>;
  subKey?: string; // NEW — appended to the Redis lock key when set
}
```

The local `runWithOrgLock` wrapper in `worker/src/index.ts:66-89` is positional `(scope, job, handler)` for ergonomics; extend it to accept a 4th `subKey?` arg and forward to the options-object base function.

Lock-busy retry, drop visibility, all other semantics unchanged — except for the `onDropped` gate below.

### 2. Gate `onDropped` on absence of `subKey`

Today `index.ts:61-64` includes `PROPOSAL_PIPELINE_SCOPE` in `CONFLUENCE_VISIBILITY_SCOPES`, so a dropped proposal-pipeline job writes `confluence_connections.syncStage = "dropped"`. That's correct for the ORG-WIDE drafter chain we have today (no in-flight sync exists alongside a proposal-pipeline drop, but the visibility surface is still org-level).

After per-proposal granularity, a drop on ONE proposal must NOT clobber the org's overall syncStage — that would lie about an unrelated sync. Gate the local `onDropped` factory in `index.ts:71-87` on `subKey === undefined`:

```ts
const onDropped =
  CONFLUENCE_VISIBILITY_SCOPES.has(scope) &&
  job.data?.orgId &&
  subKey === undefined  // NEW: skip the syncStage write for per-proposal drops
    ? async (reason) => { /* existing updateMany */ }
    : undefined;
```

Per-proposal drops will still be visible via Pino logs + the existing `runWithOrgLock` warn at `:139-141`. A future surface for per-proposal drop visibility belongs in `DocUpdateProposal` (e.g. a `draftDroppedReason` field), not on the org-level connection row.

### 3. Wire drafter + writeback to use proposalId as subKey

In `worker/src/index.ts:200-212`:

```ts
if (job.name === JOBS.GENERATE_DOC_UPDATE_DRAFT) {
  return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job,
    () => processProposalDraft(job as Job<never>),
    job.data.proposalId,  // subKey
  );
}
if (job.name === JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE) {
  return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job,
    () => processWriteProposalDraft(job as Job<never>),
    job.data.proposalId,  // subKey
  );
}
```

Drafter A on proposal X + drafter B on proposal Y → different lock keys, both run.
Drafter on proposal X + writeback on proposal X → same lock key, serialized.
Writeback after self-supersede on proposal X → same lock key, ordered.

### 4. Race-model proof obligations (TEST before shipping)

| Pair | Today | After change | Safe? | Why |
|---|---|---|---|---|
| Drafter A (prop X) + Drafter B (prop Y), same org | serial | parallel | YES | Disjoint `DocUpdateProposal.id` rows; token ledger is append-only |
| Drafter (prop X) + Writeback (prop X) | serial | serial | YES | Same subKey |
| Drafter X + Drafter X (re-enqueue after escalation, `computeFreshness.ts:670`) | serial | serial | YES | Same subKey |
| Drafter X + `reapStuckProposals` startup reaper | racey today | racey unchanged | YES | Reaper uses `applyingAt` timeout window, not the lock |
| Two writebacks on same prop X (BullMQ retry storm) | serial | serial | YES | Same subKey |

The risky pair is **drafter X + writeback X** when writeback overruns the lock TTL — but that's true today too; not regressed.

### 5. Token-ledger interaction

`ctx.ledger.recordUsage` (`generateDocUpdateDraft.ts:607`) is `ZADD` with a unique timestamp+random suffix in the value — already concurrency-safe. Two drafters writing concurrently produce two distinct entries; `totalInWindow` sums them correctly. Confirmed via independent code-read of `redisTokenLedger.ts:38-44`.

## Expected impact

- **Batched org refresh:** 30 drafts wall-clock drops from ~30 min (effective concurrency=1) to ~10 min (concurrency=3) — a 3× speedup on the worker's existing parallelism budget.
- **Lock-busy retry traffic:** drops significantly. Today retries chew through 8 attempts with backoff+jitter; with per-proposal locks, only the drafter+writeback pair on the same proposal contends.
- **Refresh chain isolation:** unchanged — refresh runs on `DOC_PIPELINE_SCOPE`, not affected by this change.

## Risk

Medium.

- **Race model is the load-bearing claim.** Mitigate with explicit interleaving tests (see Verification). If any of the safe-claims fall over, revert is trivial (omit `subKey`).
- **Lock-key cardinality:** Redis sees one key per `(scope, orgId, proposalId)` triple. Bounded by open proposal count (small — pruned by the 7-day reaper). Not a memory concern.
- **Observability gap (REQUIRED FIX in §2 above):** `index.ts:61-64` CURRENTLY includes `PROPOSAL_PIPELINE_SCOPE` in `CONFLUENCE_VISIBILITY_SCOPES`, so without the §2 `subKey === undefined` gate, per-proposal drops would spuriously write `confluence_connections.syncStage = "dropped"` and clobber the org-wide sync surface. Don't ship the lock change without the gate.
- **Same-proposal contention unchanged:** drafter+writeback on the same proposal still serialize; the 8-retry/~5min worst case from `lock-backoff-jitter.md` applies as today on supersede→writeback chains.

## Verification

- **Unit test (`runWithOrgLock.test.ts`):** assert that two `runWithOrgLock(scope, job, fn, { subKey: "A" })` and `(..., { subKey: "B" })` calls with the same orgId execute concurrently. Existing tests on the no-subKey path must keep passing.
- **Integration test (new — `__tests__/jobs/drafterPerProposalLock.test.ts`):** enqueue 5 drafter jobs for the same org on 5 distinct proposalIds. Inject a 500ms sleep into a stub `processProposalDraft`. Assert total wall-time < 2× per-draft time (proves concurrency=3 actually runs, not concurrency=1 + lock-busy waits).
- **Interleaving test:** drafter-A (prop X) + writeback-A (prop X) + drafter-B (prop Y) — assert A-pair serializes, B runs concurrently.
- **Production observability:** `DrafterRunLog.elapsedMs` p95 for orgs with >5 concurrent drafts/hour drops by ~3×. Track via `/api/v1/diagnostics/drafter-outcomes?since=7d` for representative orgs.

## Out of scope

- Per-proposal lock for other queues (refresh chain, github-ingest). Their scopes already match their concurrency budgets.
- Cancel/preempt support — see `refresh-progress-and-cancel.md`. Independent feature.
