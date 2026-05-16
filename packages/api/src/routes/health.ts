import type { FastifyInstance } from "fastify";
import IORedis from "ioredis";
import {
  WORKER_HEALTH_KEY,
  gitShaShort,
  type ApiHealthRecord,
  type WorkerHealthRecord,
} from "@antatlas/shared";
import { config } from "../config.js";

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

export interface WorkerHealthResponse {
  api: ApiHealthRecord;
  worker: WorkerHealthRecord | null;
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
    let worker: WorkerHealthRecord | null = null;
    try {
      const raw = await getRedis().get(WORKER_HEALTH_KEY);
      if (raw) worker = parseWorkerRecord(raw);
    } catch {
      // Redis read failure → treat as worker offline. The endpoint
      // must not 500 a UI poll over a transient infra blip.
    }
    return reply.code(200).send({
      api: { pid: API_PID, gitSha: API_GIT_SHA, startedAt: API_STARTED_AT },
      worker,
    });
  });
}
