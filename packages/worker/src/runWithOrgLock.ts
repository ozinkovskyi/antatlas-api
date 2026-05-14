import type { Job, Queue } from "bullmq";
import pino from "pino";
import { withOrgLock } from "./orgLock.js";

const logger = pino({ name: "runWithOrgLock" });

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

export const LOCK_BUSY_DELAY_MS = 5_000;
export const MAX_LOCK_BUSY_RETRIES = 12; // ~60s total backoff before giving up

export interface RunWithOrgLockOptions {
  scope: string;
  job: Job<{ orgId?: string; _lockBusyRetries?: number }>;
  queueByName: Record<string, Queue>;
  // Called when the retry-busy budget is exhausted and the job is about
  // to be silently dropped. The dispatcher uses this to write the drop
  // reason into a user-visible state column (e.g.
  // `ConfluenceConnection.syncDroppedAt`) so the UI doesn't lie about an
  // "in-progress" refresh that has actually failed. Errors inside the
  // callback are caught locally so a failing visibility write cannot
  // escalate into a worker crash.
  onDropped?: (reason: string) => Promise<void>;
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
      try {
        await options.onDropped(reason);
      } catch (err) {
        logger.error(
          { err, orgId, scope, jobId: job.id },
          "onDropped callback failed — drop still recorded in logs",
        );
      }
    }
    return undefined;
  }
  await queue.add(
    job.name,
    { ...job.data, _lockBusyRetries: retries },
    { delay: LOCK_BUSY_DELAY_MS },
  );
  logger.warn(
    { orgId, scope, jobId: job.id, jobName: job.name, retries },
    "Lock busy — re-enqueued with 5s delay",
  );
  return undefined;
}
