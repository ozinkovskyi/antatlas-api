// S3.4 — worker writes a single redis key on boot describing this
// process (pid + git short-sha + started-at). API's GET /health/worker
// reads it. SIGTERM hook clears it so a dead worker shows up as `null`
// in the API response (drives the FreshnessPage's "Worker offline" UI
// surface). No TTL — overwritten on every boot, cleared on shutdown.

import { redis } from "./orgLock.js";
import {
  WORKER_HEALTH_KEY,
  gitShaShort,
  type WorkerHealthRecord,
} from "@antatlas/shared";

export async function writeWorkerHealthBoot(): Promise<WorkerHealthRecord> {
  const record: WorkerHealthRecord = {
    pid: process.pid,
    gitSha: gitShaShort(),
    startedAt: new Date().toISOString(),
  };
  await redis.set(WORKER_HEALTH_KEY, JSON.stringify(record));
  return record;
}

export async function clearWorkerHealth(): Promise<void> {
  await redis.del(WORKER_HEALTH_KEY);
}
