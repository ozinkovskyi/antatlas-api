import type { Job, Queue } from "bullmq";
import { enqueue } from "@antatlas/shared";
import type { JobName } from "@antatlas/shared";
import { withOrgLock } from "./orgLock.js";
import { baseLogger } from "./lib/logger.js";

const logger = baseLogger("runWithOrgLock");

// B5.8: ingest/link/compute share a single "doc-pipeline" scope so the chain
// is serialized end-to-end on a per-org basis. Without this, a fresh ingest
// from cycle N+1 could overlap an in-flight link from cycle N (different
// scopes → independent locks). github/architecture/doc-generation are a
// separate chain and keep their own scopes.
export const DOC_PIPELINE_SCOPE = "doc-pipeline";

// Drafter + writeback share their own scope. Previously bundled into
// `DOC_PIPELINE_SCOPE`, but the drafter's Claude call regularly takes
// 3-8 minutes (Tier 1 output rate-limit + 100KB body), which blocked
// the refresh chain (ingest/link/compute, ~30-60s total) on every
// proposal touched. Race-safety analysis:
//   • Drafter and refresh write to disjoint tables — drafter touches
//     `DocUpdateProposal.draftBody`, refresh touches `DocFreshnessState`,
//     `DocCodeRef`, `MatchDecision`, `ConfluencePage`.
//   • The only cross-table read is `DocUpdateProposal.status`; the drafter
//     guards on `status==="open"` and persists transactionally, so a
//     concurrent auto-close (compute → dismissed) loses at most the
//     drafter's writes to an already-closed row (cleaned by 90-day reaper).
//   • Drafter ↔ writeback ordering MUST still serialize per-org so a
//     supersede can't race its own writeback (see worker/index.ts comment).
//     Keeping them in the SAME scope preserves that guarantee.
export const PROPOSAL_PIPELINE_SCOPE = "proposal-pipeline";

// Exponential backoff with full jitter for re-enqueueing lock-busy jobs.
//
// Pre-2026-05-14: fixed 5s × 12 retries (~60s total). Two failure modes:
//  1. Synchronized retry storm — webhook batches re-enqueue in lockstep,
//     hammering Redis on every 5s tick.
//  2. 60s wall-clock budget is short — a drafter holding the proposal
//     scope for 3-8 min exhausts retries before it finishes; the silent-
//     drop path fires even though waiting longer would have succeeded.
//
// Post-fix: exponential with 60s cap + full jitter (Marc Brooker's
// recommendation). Worst-case total wait is ~5 minutes 15 seconds across
// 8 retries — long enough to outlast a typical drafter run, with jitter
// that prevents synchronized re-enqueueing. The visibility primitive
// (refresh-silent-drop-visibility, shipped 2026-05-14) means the longer
// wait is no longer user-hostile — the UI shows a banner if we drop.
//
// Schedule (jitter-FREE upper bounds; actual delays are uniform [0, cap)):
//   retry 1 → 5_000ms  | retry 5 → 60_000ms (cap)
//   retry 2 → 10_000ms | retry 6 → 60_000ms
//   retry 3 → 20_000ms | retry 7 → 60_000ms
//   retry 4 → 40_000ms | retry 8 → 60_000ms

export const LOCK_BUSY_BASE_DELAY_MS = 5_000;
export const LOCK_BUSY_MAX_DELAY_MS = 60_000;
export const MAX_LOCK_BUSY_RETRIES = 8; // ~5min total worst-case with cap+jitter

/**
 * Compute the next re-enqueue delay for a lock-busy retry.
 *
 * Returns an integer in `[0, upperBound)` where
 * `upperBound = min(LOCK_BUSY_MAX_DELAY_MS, LOCK_BUSY_BASE_DELAY_MS * 2^(retries-1))`.
 *
 * Full jitter (uniform across the whole window) rather than partial
 * jitter or fixed-fraction so synchronized arrivals decorrelate faster.
 * `randFn` is injected for deterministic testing.
 */
export function nextLockBusyDelayMs(
  retries: number,
  randFn: () => number = Math.random,
): number {
  if (retries < 1) return 0;
  const exp = LOCK_BUSY_BASE_DELAY_MS * Math.pow(2, retries - 1);
  const upper = Math.min(LOCK_BUSY_MAX_DELAY_MS, exp);
  return Math.floor(randFn() * upper);
}

/** @deprecated Use `nextLockBusyDelayMs(retries)` — kept for tests that
 *  asserted the literal pre-2026-05-14 delay value. New code must NOT
 *  depend on a fixed delay; the retry schedule is exponential + jitter. */
export const LOCK_BUSY_DELAY_MS = LOCK_BUSY_BASE_DELAY_MS;

export interface RunWithOrgLockOptions {
  scope: string;
  job: Job<{ orgId?: string; _lockBusyRetries?: number; syncJobId?: string; parentSyncJobId?: string }>;
  queueByName: Record<string, Queue>;
  // Called when the retry-busy budget is exhausted and the job is about
  // to be silently dropped. The dispatcher uses this to close the
  // refresh chain's sync_jobs row via `refreshLifecycle.finish(...,
  // "dropped", reason)` so the UI doesn't lie about an "in-progress"
  // refresh that has actually failed.
  //
  // ATL-058: contract widened to pass `syncJobId` so the dispatcher can
  // target the canonical row without a separate prisma lookup. Extracted
  // from `job.data.syncJobId ?? job.data.parentSyncJobId` (same
  // precedence as `wrapWithLifecycle`). Errors inside the callback are
  // caught locally so a failing visibility write cannot escalate into a
  // worker crash.
  onDropped?: (reason: string, ctx: { syncJobId?: string }) => Promise<void>;
}

// Per-org single-flight: serialize the (ingest → link → compute → architecture → docgen) chain
// so two concurrent jobs for the same orgId can't interleave writes. On lock-not-acquired,
// re-enqueue with a 5s delay (B5.8) instead of silently dropping the work — silent drops let
// the in-flight run absorb both cycles' inputs and produce a stale snapshot.
export async function runWithOrgLock<T>(
  options: RunWithOrgLockOptions,
  handler: () => Promise<T>,
): Promise<T | undefined> {
  const { scope, job, queueByName } = options;
  const orgId = job.data?.orgId;
  if (!orgId) return handler();

  const result = await withOrgLock(orgId, scope, handler);
  if (result.acquired) return result.value;

  const retries = (job.data?._lockBusyRetries ?? 0) + 1;
  const queue = queueByName[job.queueName];
  if (retries > MAX_LOCK_BUSY_RETRIES || !queue) {
    logger.error(
      { orgId, scope, jobId: job.id, jobName: job.name, retries },
      "Lock busy retry exhausted or queue unmapped — dropping",
    );
    if (options.onDropped) {
      const reason = !queue
        ? `Queue not mapped for ${job.queueName}`
        : `Lock busy after ${retries} retries (scope=${scope})`;
      // ATL-058: surface the chain row id to the callback. Matches the
      // wrapWithLifecycle precedence: handler-owned `syncJobId` wins
      // over forwarded `parentSyncJobId`.
      const syncJobId = job.data?.syncJobId ?? job.data?.parentSyncJobId;
      try {
        await options.onDropped(reason, { syncJobId });
      } catch (err) {
        logger.error(
          { err, orgId, scope, jobId: job.id },
          "onDropped callback failed — drop still recorded in logs",
        );
      }
    }
    return undefined;
  }
  const delay = nextLockBusyDelayMs(retries);
  // ATL-015 — lock-busy re-enqueues append `_retry${N}` to the original
  // jobId so each backoff attempt has a distinct key. Without this, the
  // jobId-based dedup would block legitimate retries. Falls back to
  // `<jobName>_<jobId>` when the original job didn't carry an explicit
  // jobId (e.g., pre-ATL-015 jobs still in the queue during cutover, or
  // synthetic test jobs that don't construct an opts field).
  //
  // Note: BullMQ rejects custom jobIds containing `:` (reserved for its
  // internal Redis key separator) — hence `_`.
  const baseJobId = job.opts?.jobId ?? `${job.name}_${job.id}`;
  await enqueue(
    queue,
    job.name as JobName,
    { ...job.data, _lockBusyRetries: retries },
    {
      parentJob: job as Job<{ parentRequestId?: string | null }>,
      opts: { delay, jobId: `${baseJobId}_retry${retries}` },
    },
  );
  logger.warn(
    { orgId, scope, jobId: job.id, jobName: job.name, retries, delay },
    "Lock busy — re-enqueued with exponential+jitter delay",
  );
  return undefined;
}
