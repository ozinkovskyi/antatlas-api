// ATL-046 — Boundary wrapper for every BullMQ producer.
//
// One chokepoint for `queue.add()` across both API and worker processes.
// Resolves `parentRequestId` from whichever of the three input shapes the
// caller has — Fastify request (API route), parent BullMQ Job (worker
// re-enqueue), or explicit value (cron jobs pass `null`) — and threads
// it into the payload so the worker chain stays correlated end-to-end.
//
// Producer migration rule: NEVER call `queue.add(...)` directly. Always
// use `enqueue(queue, JOBS.X, payload, { ... })`. CI grep
// (ATL-048) enforces this.
//
// Future-additive: `EnqueueContext` leaves room for ATL-015's
// `jobIdSeed` (dedup key derivation) without callsite changes.

import type { Job, JobsOptions, Queue } from "bullmq";
import type { JobName } from "../constants.js";

// Minimal structural type — the wrapper reads `requestId` only.
// Avoids dragging `fastify` into shared/worker typecheck graphs
// (`fastify` lives in api/package.json only). The observability plugin
// augments `FastifyRequest` with `requestId: string`, so API callsites
// pass `request` directly and the structural shape matches.
export interface RequestWithRequestId {
  requestId: string;
}

export interface EnqueueContext {
  // API route handler — wrapper reads request.requestId
  request?: RequestWithRequestId;
  // Worker re-enqueue — wrapper reads job.data.parentRequestId
  parentJob?: Job<{ parentRequestId?: string | null }>;
  // Explicit override (cron jobs pass null; tests pass any value)
  parentRequestId?: string | null;
  opts?: JobsOptions;
}

export interface WithParentRequestId {
  parentRequestId: string | null;
}

// `P extends object` lets typed payload interfaces (like ProcessPushEventPayload,
// ClassifyChangePayload) pass without an index signature. The stricter
// `Record<string, unknown>` would reject them. The spread + return cast handle
// the runtime + downstream type unchanged.
export async function enqueue<P extends object>(
  queue: Queue,
  jobName: JobName,
  payload: P,
  ctx: EnqueueContext = {},
): Promise<Job<P & WithParentRequestId>> {
  const parentRequestId =
    ctx.request?.requestId ??
    ctx.parentJob?.data?.parentRequestId ??
    ctx.parentRequestId ??
    null;
  const enriched = { ...payload, parentRequestId };
  // Omit the `opts` arg entirely when not provided — keeps the underlying
  // Queue.add call site arity-stable for the (legacy + new) mocks that
  // assert on toHaveBeenCalledWith(name, payload).
  const job =
    ctx.opts === undefined
      ? await queue.add(jobName, enriched)
      : await queue.add(jobName, enriched, ctx.opts);
  return job as Job<P & WithParentRequestId>;
}
