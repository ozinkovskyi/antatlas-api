# Refresh — per-stage progress + cancel button

**Status:** Backlog — P1.
**Effort estimate:** 3-5 days.
**Depends on:** `refresh-silent-drop-visibility.md` (visibility primitives) ideally first; not strictly required.

---

## The finding

Today `syncStage` has 3 coarse buckets (`ingesting`, `linking`, `computing`, `done`). The frontend shows a binary "Refreshing… 0m 32s" timer with no granularity. On a 100-page org this can take 1-2 minutes; on a 1000-page org it can take 5-10 minutes. Users have no way to tell:

- Whether anything is progressing
- Which stage is the slow one
- How long is left
- Whether to wait or do something else

There's also no Cancel — once started, you wait or kill the worker.

## Proposed fix

### Progress surface

Add to `ConfluenceConnection`:

```prisma
syncPageCount      Int?      // populated by ingestConfluence when it knows total
syncPageProcessed  Int?      // bumped by each stage as it processes pages
syncStageStartedAt DateTime? // for per-stage ETA
```

Updates:
- `ingestConfluence`: after `Fetched Confluence spaces`, write `syncPageCount = sum(pageCount per space)`. Bump `syncPageProcessed` after each space's `Upserting pages` completes.
- `linkDocsToCode`: bump `syncPageProcessed` after each batch of `LINK_CONCURRENCY` pages finishes.
- `computeFreshness`: similar bumps for chunked compute (currently all-or-nothing — may need chunking added).

### UI surface

`FreshnessPage.tsx` swaps the binary timer for a stepper:

```
Ingesting    ✓ 26/26 pages   12s
Linking      ●  8/26 pages   00:42 (estimated 1m left)
Scoring      ○  pending
```

Plus a `Cancel` button next to the stage indicator.

### Cancel surface

New endpoint `POST /api/v1/freshness/refresh/cancel`:
- Sets `syncStage = "cancelled"`, `syncFinishedAt = now()`.
- Job handlers check `syncStage` at every chunk boundary; if `cancelled`, bail early (don't try to advance to the next stage).
- BullMQ jobs return without erroring (they wrote the cancellation outcome correctly).

Cancellation is **cooperative** — the active Claude/Confluence call still completes; we just stop chaining after.

## Race-safety

- Cancel during `linking` mid-Claude-call: in-flight `callClaude` finishes, signal is written, but next batch is skipped. Worst case: half-linked pages — fine, next refresh re-links them.
- Cancel during `computing`: in-flight DB write completes, but no next chunk. Freshness scores partial — `computeFreshness` should be idempotent on re-run (it already is via `upsert`).

## Out of scope

- Cancel mid-Claude-call (would need streaming + AbortController — see `drafter-streaming.md`)
- Resume-from-cancellation (just re-run; cheap with `incremental-linking` shipped)

## UX details to nail

- ETA must be a clear ESTIMATE, never a promise. "Estimated 1m left" not "1m left".
- If a stage hangs (last update >2min ago), show "Stage taking longer than usual" rather than a stale ETA.
- Cancel button is hidden in the first 5 seconds (avoid trigger-happy abort on a fast refresh).
