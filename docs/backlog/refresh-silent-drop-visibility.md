# Refresh — silent job drops are invisible in the UI

**Status:** Backlog — P0 follow-up to the 2026-05-14 scope split.
**Effort estimate:** 1 day.
**Depends on:** nothing (scope split already shipped).

---

## The finding

`runWithOrgLock.ts:39-44` writes `logger.error("Lock busy retry exhausted — dropping")` and returns `undefined`. Nothing else happens:
- The Confluence connection's `syncStage` is **not** flipped to a failure state.
- The frontend keeps polling and sees `syncStage = "ingesting"` indefinitely.
- After 30 minutes `reapStuckSyncs` flips it to `done` — but **no actual ingestion happened**.

User-visible symptom: "Refreshing…" spinner runs forever, then suddenly "done" with no fresh data. The scope split (2026-05-14) made the underlying drop rarer, but it can still happen on any single-flight collision (webhook + manual refresh, two tabs, etc.).

## Proposed fix

Two surfaces, one DB column.

### 1. Surface drop on the connection row

Add `syncDroppedAt: DateTime?` and `syncDroppedReason: String?` to `ConfluenceConnection` schema. When `runWithOrgLock` exhausts retries:

```ts
if (retries > MAX_LOCK_BUSY_RETRIES) {
  await prisma.confluenceConnection.update({
    where: { orgId },
    data: {
      syncStage: "dropped",
      syncDroppedAt: new Date(),
      syncDroppedReason: `Lock busy after ${retries} retries (scope=${scope})`,
      syncError: null,
    },
  });
  return undefined;
}
```

This needs prisma access inside `runWithOrgLock`, which it doesn't have today — refactor to pass a small `onDropped(reason)` callback from the worker dispatcher.

### 2. Surface to the API

`routes/freshness.ts:746-754` (`already_running` branch) extends to return `syncDroppedAt` + `syncDroppedReason` when present. The `/refresh` POST handler also unblocks a `dropped` state — currently `dropped` isn't in the in-flight list, so a new claim succeeds. Good.

### 3. Surface to the UI

`FreshnessPage.tsx` shows a small inline banner above the freshness table:

> "⚠ Last refresh dropped: lock held by another job. Click Refresh to retry."

Banner clears when `syncStage` is back to `done` AND a successful run completed since the drop.

## Why this matters

Without it, the scope split (2026-05-14) is invisible — it reduces the **frequency** of the bug class but not the **visibility** when it does fire. Users still won't trust the refresh spinner.

## Out of scope

- Per-stage progress (separate backlog `refresh-progress-and-cancel.md`)
- Job-level cancel (same file)
- Auto-retry on drop (let user decide; auto-retry could re-introduce the original storm)
