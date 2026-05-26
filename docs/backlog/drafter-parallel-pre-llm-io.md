# Drafter — parallelize pre-LLM I/O

**Status:** Backlog — P1 perf.
**Effort estimate:** 1d.
**Depends on:** nothing.

---

## The finding

The drafter orchestrator (`packages/worker/src/jobs/generateDocUpdateDraft.ts:198-330`) runs five awaits in strict sequence:

| Step | Line | What | Cost |
|---|---|---|---|
| 1 | `:203` | `loadProposalContext` — Prisma read of `DocUpdateProposal` + `Match` + `DocSource` + `DocFreshnessState` | ~10-30ms (1-2 DB round-trips) |
| 2 | `:217` | `loadConsent` — Prisma read of `OrganizationSettings` | ~5-15ms |
| 3 | `:235` | `ctx.ledger.totalInWindow` — Redis ZRANGEBYSCORE on per-org token ledger | ~5-10ms |
| 4 | `:272` | `ctx.fetcher.fetchPageBody` — Confluence GET via `withEphemeralFetch` | **~300-1500ms** (network) |
| 5 | `:330` | `loadEvidence` — Prisma reads of `RepoChangeEvent` + `SpecChangeSignal` | ~10-30ms |

After step 1 (`loaded` is materialized), steps 2-5 are independent — they hit different stores, with no data dependency between them. Today they wait on each other for no good reason.

The dominant cost is the body fetch (network). Burying 30-60ms of DB + Redis work behind it costs nothing; running them in parallel with the fetch saves that 30-60ms outright, and the parallel pattern also lets us pipeline future I/O additions cheaply.

## Proposed fix

After `loadProposalContext`, run the cheap synchronous gates first (they're already evaluated on `loaded` and cost zero), then parallel-fetch the rest:

```ts
const loaded = await loadProposalContext(ctx, proposalId);
if (loaded === null) return { outcome: "noop-not-found", proposalId };
if (loaded.status !== "open") return { outcome: "noop-status", ... };

// Cheap synchronous gates from `loaded` — short-circuit BEFORE parallel fetch.
// Saves a wasted body GET on guaranteed-abstain runs.
if (loaded.matchScore !== null && loaded.matchScore < ctx.policy.matchScoreThreshold) {
  return await abstain(ctx, loaded, "low-confidence", ...);
}
if (loaded.matchRepoId === null && loaded.matchSpecId === null) {
  return await abstain(ctx, loaded, "missing-target", ...);
}
if (loaded.evergreen) {
  return await abstain(ctx, loaded, "evergreen", ...);
}

// Parallel I/O: consent + ledger + evidence + body fetch.
const [consent, used, evidence, bodyResult] = await Promise.all([
  loadConsent(ctx, loaded.orgId),
  ctx.ledger.totalInWindow(loaded.orgId, ctx.policy.tokenBudgetWindowMs, ctx.now()),
  loadEvidence(ctx, loaded),
  loaded.confluencePageId === null
    ? Promise.resolve({ ok: false, reason: "missing-page" } as const)
    : safeFetchBody(ctx, loaded),
]);

// Then run the gates that depend on parallel-fetched data, in the same order
// as today: consent → budget → fetch-result.
if (consent.noLLMMode || !consent.docBodyToLLM) return await abstain(..., "no-consent", ...);
if (used >= consent.tokenBudgetPerHour) return await abstain(..., "budget-exhausted", ...);
if (!bodyResult.ok) return await abstain(..., "fetch-failed", bodyResult.reason);

const currentBody = stripTrailingSourcesFooters(bodyResult.body);
// ... rest unchanged
```

`safeFetchBody` wraps the fetcher call + the existing try/catch into an `Either`-shaped return so `Promise.all` doesn't reject when the fetch fails — keeps the abstain path purely data-driven.

The idempotency check (`generateDocUpdateDraft.ts:257-264`) currently lives between consent and fetch. It depends ONLY on `loaded` (existing draft IDs vs evidence event IDs), so keep it where it is logically; the new evidence load gives us `loaded.evidenceEventIds` already, so this becomes a pure comparison. Place it AFTER the parallel batch, before any post-LLM work. Cost is one extra body fetch on idempotent re-runs (~1500ms wasted) — but idempotent re-runs are rare (only when evidence is stable AND a draft already exists). Acceptable cost; if we observe a hot loop, hoist the idempotency check to run BEFORE the parallel batch using `loaded.evidenceEventIds` (already on `loaded`).

## Expected impact

- **Pre-Claude wall-time:** drops from `sum(consent, ledger, evidence) + bodyFetch` ≈ 350-1550ms to `max(consent, ledger, evidence, bodyFetch)` ≈ 300-1500ms. Net saving ~50-300ms per draft.
- **Wasted body fetches:** bounded — gated by cheap sync checks (matchScore/repoId/evergreen) before the parallel batch. Only "drafter would have proceeded but consent flipped to false" wastes a fetch; consent rarely flips mid-call.
- **Throughput:** with concurrency=3 on `LLM_ANALYSIS`, three drafters finishing 100-300ms faster each = freed worker slots more often.

## Risk

Low.

- **Wasted body fetch on consent-fail:** mitigated by hoisting cheap gates. Consent is org-level and stable across the second-scale window of a single draft run.
- **Idempotency check placement:** moved from before-fetch to after-fetch (one wasted fetch on idempotent runs). If telemetry shows >5% of runs are noop-idempotent, hoist the check before the parallel batch (data is already in `loaded`).
- **Error semantics unchanged:** abstain reasons (`no-consent`, `budget-exhausted`, `fetch-failed`) are written in the same order as today; the only difference is they're evaluated against pre-resolved values.

## Verification

- **Unit test (`generateDocUpdateDraft.test.ts`):** mock each dep with a deferred Promise; assert all four `Promise.all` members are invoked before any resolve. Assert abstain reasons fire in the documented priority order when multiple conditions hold.
- **Latency test (`generateDocUpdateDraft.bench.ts`, new):** mock fetch with 1000ms latency, mock the 3 DB/Redis reads with 50ms each. Assert total wall-time < 1100ms (vs ~1150ms sequential).
- **Production observability:** `DrafterRunLog.elapsedMs` drops by 50-300ms in p50/p95. Confirm via `/api/v1/diagnostics/drafter-outcomes?since=7d` before/after.

## Out of scope

- Caching `loadConsent` per org with TTL — sub-ms read, no real saving. Defer.
- Caching body fetch — violates the trust-gate invariant (`withEphemeralFetch` lifecycle is the whole point). Never.
