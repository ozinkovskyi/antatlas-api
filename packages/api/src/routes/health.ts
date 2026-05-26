import type { FastifyInstance } from "fastify";
import IORedis from "ioredis";
import {
  WORKER_HEALTH_KEY,
  WORKER_HEALTH_KEY_PREFIX,
  gitShaShort,
  type ApiHealthRecord,
  type WorkerHealthRecord,
} from "@antatlas/shared";
import { config } from "../config.js";
import { notifyDeploySkew, resetDeploySkewDedupe } from "../services/opsAlerts.js";

// S3.4 — lazy IORedis singleton scoped to the API process. We don't
// want to spin up the connection at module-load (would surprise tests
// that don't expect one) — wait until the first /health/worker call.
let _redis: IORedis | null = null;
function getRedis(): IORedis {
  if (_redis) return _redis;
  _redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
    // Lazy connect — same reason as above; tests that mock `ioredis`
    // get the mock without us forcing a real socket.
    lazyConnect: false,
  });
  return _redis;
}

// Captured once at module-load so the API's identity is stable across
// requests — survives between worker-health polls.
const API_STARTED_AT = new Date().toISOString();
const API_PID = process.pid;
const API_GIT_SHA = gitShaShort();

// Deploy-skew tracking: timestamp of the FIRST observation in the
// current skew episode. null while api and worker SHAs match. Exposed
// to the UI as `skewSince` so the dashboard can escalate the pill from
// yellow → red after a threshold (operator-visible signal that the
// auto-restart watchdog isn't recovering — manual intervention needed).
//
// Module-scope (not Redis-backed) — single-process API; an API
// restart resets the timer, which is acceptable because a restart
// usually IS the corrective action.
let SKEW_SINCE: number | null = null;

// Test-only reset hook. Production code MUST NOT call this; it's
// exported with a deliberate underscore prefix.
export function _resetSkewStateForTests(): void {
  SKEW_SINCE = null;
  resetDeploySkewDedupe();
}

export interface WorkerHealthResponse {
  api: ApiHealthRecord;
  /** @deprecated use `workers[]`. Kept = `workers[0] ?? null` for back-compat with existing UI consumers. */
  worker: WorkerHealthRecord | null;
  /** All live worker processes (per-pid keys). Length > 1 = multi-worker
   *  state; combined with a sha-mismatch among them = orphan round-robin
   *  hazard that the boot guard would have refused on next restart. */
  workers: WorkerHealthRecord[];
  /** True when `workers.length > 1`. Convenience for the frontend pill. */
  multiWorker: boolean;
  /** True when `workers` contains ≥2 distinct gitShas — distinct from
   *  the single-worker api↔worker skew tracked by `skewSince`. */
  workerShaSkew: boolean;
  skewSince: string | null;
}

// Validate that a parsed redis record has every required field with
// the right type. Forward-compat hardening: a worker on an older
// build writes fewer fields, and we'd rather surface `worker: null`
// than send a partial record the frontend can't interpret.
function parseWorkerRecord(raw: string): WorkerHealthRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<WorkerHealthRecord>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.gitSha !== "string" ||
      typeof parsed.bootedAt !== "string" ||
      typeof parsed.lastHeartbeatAt !== "string" ||
      typeof parsed.waitingCount !== "number" ||
      (parsed.lastJobCompletedAt !== null && typeof parsed.lastJobCompletedAt !== "string")
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      gitSha: parsed.gitSha,
      bootedAt: parsed.bootedAt,
      lastHeartbeatAt: parsed.lastHeartbeatAt,
      lastJobCompletedAt: parsed.lastJobCompletedAt ?? null,
      waitingCount: parsed.waitingCount,
    };
  } catch {
    return null;
  }
}

export async function healthRoutes(fastify: FastifyInstance) {
  fastify.get("/health", async (_request, reply) => {
    return reply.code(200).send({ status: "ok", timestamp: new Date().toISOString() });
  });

  // S3.4 + S5 — deploy-state surface for the FreshnessPage chip.
  // Returns the API's own identity (fixed at module-load) and the
  // most recently published worker heartbeat. `worker: null` when
  // the key is missing, malformed, or unreadable — the redis TTL
  // (90s) plus this endpoint's defensive parsing together ensure
  // an offline worker can't be misrepresented as alive.
  // Unauthenticated to mirror /health — non-sensitive operational data.
  fastify.get<{ Reply: WorkerHealthResponse }>("/api/v1/health/worker", async (_request, reply) => {
    // Primary read: per-pid keys (returns ALL live workers). Falls
    // back to the legacy single-writer key only when the per-pid set
    // is empty — handles the deprecation window where some workers
    // are still on the old code path.
    let workers: WorkerHealthRecord[] = [];
    try {
      const redis = getRedis();
      const keys = await redis.keys(`${WORKER_HEALTH_KEY_PREFIX}*`);
      if (keys.length > 0) {
        const raws = await redis.mget(...keys);
        for (const raw of raws) {
          if (raw === null) continue; // key expired between KEYS and MGET
          const parsed = parseWorkerRecord(raw);
          if (parsed !== null) workers.push(parsed);
        }
      }
      // Fallback to legacy single key only when no per-pid records found.
      // Avoids double-counting the same worker (legacy + per-pid both
      // written by the same process).
      if (workers.length === 0) {
        const legacyRaw = await redis.get(WORKER_HEALTH_KEY);
        if (legacyRaw) {
          const legacy = parseWorkerRecord(legacyRaw);
          if (legacy) workers = [legacy];
        }
      }
    } catch {
      // Redis read failure → treat as worker offline. The endpoint
      // must not 500 a UI poll over a transient infra blip.
    }

    // Back-compat surface: `worker` = first element OR null. Existing
    // UI consumers reading `body.worker.*` keep working until they
    // migrate to `body.workers[]`.
    const worker = workers.length > 0 ? workers[0]! : null;
    const multiWorker = workers.length > 1;
    const uniqueShas = new Set(workers.map((w) => w.gitSha));
    const workerShaSkew = uniqueShas.size > 1;

    // Deploy-skew detection (api↔worker). Only when AT LEAST ONE worker
    // is observable AND no worker matches the API's sha. With multi-
    // worker, prefer the optimistic read — if ANY worker matches us,
    // treat as in-sync (the orphan-flagging is workerShaSkew's job).
    const anyMatchesApi = workers.some((w) => w.gitSha === API_GIT_SHA);
    if (workers.length > 0 && !anyMatchesApi) {
      if (SKEW_SINCE === null) {
        SKEW_SINCE = Date.now();
        notifyDeploySkew({
          apiSha: API_GIT_SHA,
          workerSha: workers[0]!.gitSha,
          observedAt: new Date(SKEW_SINCE),
        });
      }
    } else if (workers.length > 0 && anyMatchesApi) {
      // At least one worker matches — clear skew. Worker-sha skew
      // between workers themselves is a separate signal (workerShaSkew).
      if (SKEW_SINCE !== null) {
        SKEW_SINCE = null;
        resetDeploySkewDedupe();
      }
    }

    return reply.code(200).send({
      api: { pid: API_PID, gitSha: API_GIT_SHA, startedAt: API_STARTED_AT },
      worker,
      workers,
      multiWorker,
      workerShaSkew,
      skewSince: SKEW_SINCE !== null ? new Date(SKEW_SINCE).toISOString() : null,
    });
  });
}
