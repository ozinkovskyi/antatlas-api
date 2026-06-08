// S5.1+S5.2 — worker liveness signal.
//
// Replaces the S3.4 "write once on boot, DEL on SIGTERM" pattern.
// The boot-only design lied over time: a worker that booted 6h ago
// and deadlocked 2h ago still showed "Worker · 6h ago" with no
// indication of dysfunction. Now the worker writes a heartbeat
// every HEARTBEAT_INTERVAL_MS with a TTL of KEY_TTL_MS (3× cycle).
// A SIGKILL'd worker's key auto-expires within the TTL window —
// no more lingering false-alive state.
//
// Each heartbeat also samples doc-pipeline queue context
// (waitingCount + lastJobCompletedAt) so the UI can distinguish
// "alive + idle" from "alive + backed up" from "alive but stuck".

import type { Queue } from "bullmq";
import { redis } from "./orgLock.js";
import { confluenceQueue, freshnessQueue, llmQueue } from "./queues.js";
import {
  WORKER_HEALTH_KEY,
  WORKER_HEALTH_KEY_PREFIX,
  gitShaShort,
  type WorkerHealthRecord,
} from "@antatlas/shared";
import { refreshSoleWorkerKey } from "./workerSingletonGuard.js";
import { baseLogger } from "./lib/logger.js";

const logger = baseLogger("workerHealth");

const HEARTBEAT_INTERVAL_MS = 30_000;
const KEY_TTL_MS = 90_000;

// Queues whose backlog + last-completion meaningfully proxy "is the
// doc-freshness pipeline making progress". Architecture / doc-gen
// queues are out of scope — they fire less often and would
// obscure the signal.
const DOC_PIPELINE_QUEUES: Queue[] = [confluenceQueue, freshnessQueue, llmQueue];

let heartbeatTimer: NodeJS.Timeout | null = null;
let bootedAt = "";

async function sampleQueueContext(): Promise<{
  waitingCount: number;
  lastJobCompletedAt: string | null;
}> {
  try {
    // Two parallel fan-outs: one per queue, one method each. O(1)
    // redis hits per call; total 6 round-trips per heartbeat.
    const [waitingResults, completedResults] = await Promise.all([
      Promise.allSettled(DOC_PIPELINE_QUEUES.map((q) => q.getWaitingCount())),
      Promise.allSettled(DOC_PIPELINE_QUEUES.map((q) => q.getCompleted(0, 0))),
    ]);

    const waitingCount = waitingResults.reduce((sum, r) => {
      return r.status === "fulfilled" ? sum + r.value : sum;
    }, 0);

    let latestFinishedOn: number | null = null;
    for (const r of completedResults) {
      if (r.status !== "fulfilled") continue;
      for (const job of r.value) {
        if (typeof job.finishedOn === "number" && (latestFinishedOn === null || job.finishedOn > latestFinishedOn)) {
          latestFinishedOn = job.finishedOn;
        }
      }
    }

    return {
      waitingCount,
      lastJobCompletedAt: latestFinishedOn !== null ? new Date(latestFinishedOn).toISOString() : null,
    };
  } catch (err) {
    // Queue introspection must never crash the heartbeat — liveness
    // is the primary signal; queue context is a useful extra.
    logger.warn({ err }, "sampleQueueContext failed — proceeding with defaults");
    return { waitingCount: 0, lastJobCompletedAt: null };
  }
}

async function writeHealthSnapshot(): Promise<WorkerHealthRecord> {
  const { waitingCount, lastJobCompletedAt } = await sampleQueueContext();
  const record: WorkerHealthRecord = {
    pid: process.pid,
    gitSha: gitShaShort(),
    bootedAt,
    lastHeartbeatAt: new Date().toISOString(),
    lastJobCompletedAt,
    waitingCount,
  };
  const json = JSON.stringify(record);
  // Two writes per heartbeat:
  //   1. Legacy single-writer key (deprecated, kept for back-compat
  //      with old API readers during the deprecation window).
  //   2. Per-pid key the new endpoint scans to surface ALL live
  //      workers (multi-worker state was invisible in the legacy
  //      last-writer-wins shape).
  // Both reuse the same JSON payload + TTL — semantics identical.
  await redis.set(WORKER_HEALTH_KEY, json, "PX", KEY_TTL_MS);
  await redis.set(
    `${WORKER_HEALTH_KEY_PREFIX}${process.pid}`,
    json,
    "PX",
    KEY_TTL_MS,
  );
  // Singleton guard — refresh the per-pid key on the same cadence so the
  // next boot's `assertSoleWorker` scan sees us as alive. No new timer
  // needed; piggybacks the existing 30s heartbeat. Best-effort — a
  // failure here must not prevent the primary health key from being
  // written, which is the load-bearing UI signal.
  try {
    await refreshSoleWorkerKey(redis);
  } catch (err) {
    logger.warn({ err }, "singleton key refresh failed — guard will rely on next tick");
  }
  return record;
}

export async function startWorkerHealthHeartbeat(): Promise<WorkerHealthRecord> {
  bootedAt = new Date().toISOString();
  // Write once synchronously on boot so the API endpoint returns
  // a fresh record immediately (no 30s gap before first signal).
  const first = await writeHealthSnapshot();
  heartbeatTimer = setInterval(() => {
    writeHealthSnapshot().catch((err) => {
      logger.warn({ err }, "heartbeat write failed — will retry next tick");
    });
  }, HEARTBEAT_INTERVAL_MS);
  // unref so the interval doesn't block clean process exit during
  // SIGTERM (`stopWorkerHealthHeartbeat` clears it anyway, but
  // belt + suspenders).
  heartbeatTimer.unref();
  return first;
}

export async function stopWorkerHealthHeartbeat(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  // Clean up BOTH keys on shutdown. The per-pid key would auto-expire
  // within KEY_TTL_MS anyway, but explicit cleanup means the dashboard
  // reflects the offline worker immediately rather than after the TTL
  // window. Legacy key kept for back-compat with old API readers.
  await redis.del(WORKER_HEALTH_KEY);
  await redis.del(`${WORKER_HEALTH_KEY_PREFIX}${process.pid}`);
}

// Test-only — exported so tests can drive the heartbeat write
// without waiting for the real interval.
export const __test_only = {
  writeHealthSnapshot,
  sampleQueueContext,
  HEARTBEAT_INTERVAL_MS,
  KEY_TTL_MS,
};
