// ATL-047 — Shared worker logger factory.
//
// Every job processor calls `sharedLogger(name, job)` at the top of its
// run() function; every downstream `logger.info(...)` then carries
// jobId / orgId / parentRequestId for free.
//
// Non-job worker files use `baseLogger(name)` at module scope so
// redaction + serialisers stay consistent across the process (replaces
// per-file `pino({ name })` calls that ignored the shared redact config).
//
// Producer side (parentRequestId on enqueued payloads) is closed by
// ATL-046's enqueue() wrapper at packages/shared/src/queue/enqueue.ts.

import type { Logger } from "pino";
import { createLogger } from "@antatlas/shared";

export interface JobLike {
  id?: string;
  data?: { orgId?: string | null; parentRequestId?: string | null };
}

// Memoise per-name base loggers — pino instance creation isn't free
// and the worker spawns thousands of jobs per hour at pilot scale.
const baseCache = new Map<string, Logger>();

export function baseLogger(name: string): Logger {
  let logger = baseCache.get(name);
  if (!logger) {
    logger = createLogger(name);
    baseCache.set(name, logger);
  }
  return logger;
}

export function sharedLogger(name: string, job: JobLike): Logger {
  return baseLogger(name).child({
    jobId: job.id ?? null,
    orgId: job.data?.orgId ?? null,
    parentRequestId: job.data?.parentRequestId ?? null,
  });
}
