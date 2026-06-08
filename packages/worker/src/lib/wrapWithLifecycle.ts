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
import { IllegalTransitionError } from "@antatlas/shared";
import { refreshLifecycle } from "./refreshLifecycle.js";
import { baseLogger } from "./logger.js";

interface LifecyclePayload {
  syncJobId?: string;
  parentSyncJobId?: string;
}

const logger = baseLogger("wrapWithLifecycle");

/**
 * Run the handler body inside a try/catch that guarantees the
 * sync_jobs row is closed if the handler throws. On success the wrapper
 * is a no-op — the handler itself is responsible for calling
 * `refreshLifecycle.finish()` on its happy-path terminal transitions
 * (the wrapper can't know whether the handler succeeded enough to
 * warrant a "done" vs needs a "failed").
 *
 * 2026-06-08 hardening — Two specific failure modes now surface
 * loudly instead of silently corrupting state:
 *
 *   1. IllegalTransitionError (programmer error: advance into
 *      non-in-flight stage, finish on a NULL row). These are real
 *      bugs in the handler logic — log at ERROR, propagate to
 *      BullMQ for DLQ visibility. The row stays as-is; we do NOT
 *      blanket-mark it failed.
 *
 *   2. finish() itself failing mid-cleanup (DB unreachable). The
 *      primary handler error still goes to BullMQ, but the
 *      secondary failure is now LOGGED — pre-fix it was silently
 *      swallowed and the periodic reaper was the only recovery
 *      path. The reaper still runs; the log just makes prod
 *      debuggable.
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
    // IllegalTransitionError is a programmer error inside the handler,
    // not a runtime data error. Don't mark the row failed (that would
    // override potentially-correct upstream state) — just log + rethrow
    // so BullMQ surfaces it for DLQ inspection.
    if (err instanceof IllegalTransitionError) {
      logger.error(
        {
          err,
          jobId: job.id,
          jobName: job.name,
          syncJobId,
          fromStatus: err.fromStatus,
          toStage: err.toStage,
        },
        "wrapWithLifecycle.illegal_transition — handler invoked advance/finish with bad arguments",
      );
      throw err;
    }
    try {
      await refreshLifecycle.finish(
        syncJobId,
        "failed",
        err instanceof Error ? err.message : String(err),
      );
    } catch (finishErr) {
      // Pre-fix this was a silent swallow. Now it's a structured log
      // so a DB-unreachable mid-cleanup is observable in prod even
      // though the periodic reaper is the actual recovery mechanism.
      logger.error(
        {
          err: finishErr,
          primaryErr: err instanceof Error ? err.message : String(err),
          jobId: job.id,
          jobName: job.name,
          syncJobId,
        },
        "wrapWithLifecycle.finish_failed — DB unreachable mid-cleanup; reaper will sweep",
      );
    }
    throw err;
  }
}
