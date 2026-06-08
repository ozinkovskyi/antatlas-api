// ATL-057 — safety-net wrapper that ensures a sync_jobs row is closed
// even when an unhandled exception escapes the worker handler. Without
// this, a worker crash mid-chain leaves the row stuck in `status='active'`
// until `runReaperLoop` sweeps it (~6min). The wrapper catches the
// throw, calls `RefreshLifecycle.finish(syncJobId, "failed", err.msg)`
// in a try/finally, then rethrows so BullMQ's retry/DLQ semantics still
// apply.
//
// Side-channel jobs (targeted page-edit `linkDocsToCode` /
// `computeFreshness` triggered by Confluence webhooks) carry NO
// `syncJobId` and NO `parentSyncJobId` in their payload — those runs
// must NOT touch the lifecycle (they're incremental recomputes, not
// refreshes). The wrapper detects the missing id and skips the
// lifecycle bookkeeping entirely.

import type { Job } from "bullmq";
import { refreshLifecycle } from "./refreshLifecycle.js";

interface LifecyclePayload {
  syncJobId?: string;
  parentSyncJobId?: string;
}

/**
 * Run the handler body inside a try/catch that guarantees the
 * sync_jobs row is closed if the handler throws. On success the wrapper
 * is a no-op — the handler itself is responsible for calling
 * `refreshLifecycle.finish()` on its happy-path terminal transitions
 * (the wrapper can't know whether the handler succeeded enough to
 * warrant a "done" vs needs a "failed").
 */
export async function wrapWithLifecycle<T, P extends LifecyclePayload>(
  job: Job<P>,
  fn: () => Promise<T>,
): Promise<T> {
  const syncJobId = job.data?.syncJobId ?? job.data?.parentSyncJobId;
  if (!syncJobId) {
    // Side-channel run — no lifecycle bookkeeping. Run the handler
    // body unwrapped; any exception flows up to BullMQ unchanged.
    return await fn();
  }
  try {
    return await fn();
  } catch (err) {
    // Best-effort close. We swallow errors from finish() because the
    // primary error (the one that escaped the handler) is what BullMQ
    // needs to see for retry/DLQ. A failing finish() at this point
    // means the DB is unreachable — the periodic reaper will sweep
    // the row on the next 60s tick.
    try {
      await refreshLifecycle.finish(
        syncJobId,
        "failed",
        err instanceof Error ? err.message : String(err),
      );
    } catch {
      // Intentional swallow — see comment above.
    }
    throw err;
  }
}
