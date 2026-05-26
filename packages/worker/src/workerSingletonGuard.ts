// Boot-edge guard against orphan-worker round-robin.
//
// Failure mode (observed 2026-05-26): `pnpm dev:worker` watch process
// stays alive across days; a separate `nohup node dist/index.js` boot
// adds a SECOND BullMQ Worker pointed at the same Redis. BullMQ then
// round-robins jobs — half the work hits each. If the two workers are
// on different gitShas, ~50% of jobs run stale code: fixes appear
// to half-work, telemetry shows averaged-out garbage, debugging burns
// hours hunting ghosts. See `feedback_orphan_process_hygiene` memory
// + `docs/backlog/dev-worker-singleton-guard.md` for the full story.
//
// This guard sits BEFORE BullMQ Worker registration in
// `worker/src/index.ts`. On boot:
//   1. Scan `antatlas:worker:active:<pid>` keys
//   2. For each key whose pid is BOTH alive (process.kill 0) AND
//      registered with a different gitSha, log + process.exit(2)
//   3. Otherwise, write our own per-pid key (TTL 90s, refreshed by
//      `workerHealth.writeHealthSnapshot` every 30s)
//
// `process.exit(2)` is intentional — exit code 2 means "operator
// action required" (distinct from 1 = unhandled exception). Service
// supervisors and `scripts/service.sh` already verify liveness 2s
// after spawn; the failure surfaces clearly in `.logs/worker.log`.
//
// Liveness check via `process.kill(pid, 0)` is the cheapest mechanism
// that distinguishes "key TTL hasn't expired yet from a SIGKILL'd
// worker" (don't false-block) vs "another worker actually running"
// (refuse). On Docker / Linux user-ns this can produce false positives
// — accepted; production uses orchestrator-level singleton, this guard
// is dev-only protection. See backlog item §Risk.

import type { Redis } from "ioredis";
import { gitShaShort } from "@antatlas/shared";

export const WORKER_SINGLETON_KEY_PREFIX = "antatlas:worker:active:";
export const WORKER_SINGLETON_KEY_TTL_SEC = 90;

export interface SingletonGuardLogger {
  error(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

export interface AssertSoleWorkerOptions {
  /** Injection seam for tests — defaults to `process.kill`. */
  isPidAlive?: (pid: number) => boolean;
  /** Injection seam for tests — defaults to `process.exit`. */
  exit?: (code: number) => never;
  /** Injection seam for tests — defaults to `process.pid` + `gitShaShort()`. */
  myPid?: number;
  mySha?: string;
}

/** Conflict descriptor — surfaced in the refusal log so the operator
 *  can copy-paste the kill command. */
export interface WorkerConflict {
  pid: number;
  sha: string;
}

/**
 * Verify no other worker is registered with a different gitSha.
 * Throws (via `process.exit(2)`) on conflict. On success, writes
 * the per-pid key so future boots see us.
 *
 * Pure-fn around `redis` + injection seams — easy to test without
 * spawning subprocesses.
 */
export async function assertSoleWorker(
  redis: Redis,
  logger: SingletonGuardLogger,
  options: AssertSoleWorkerOptions = {},
): Promise<void> {
  const myPid = options.myPid ?? process.pid;
  const mySha = options.mySha ?? gitShaShort();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const exit = options.exit ?? ((code: number) => process.exit(code));

  const keys = await redis.keys(`${WORKER_SINGLETON_KEY_PREFIX}*`);
  const conflicts: WorkerConflict[] = [];

  for (const key of keys) {
    const pid = parseInt(key.slice(WORKER_SINGLETON_KEY_PREFIX.length), 10);
    if (!Number.isFinite(pid) || pid === myPid) continue;
    // Liveness check — TTL alone doesn't tell us (a SIGKILL'd worker's
    // key lingers up to KEY_TTL_SEC). process.kill(pid, 0) returns
    // without signalling and throws if the process is gone.
    if (!isPidAlive(pid)) continue;
    const sha = (await redis.get(key)) ?? "unknown";
    if (sha !== mySha) {
      conflicts.push({ pid, sha });
    }
  }

  if (conflicts.length > 0) {
    const killCmd = conflicts.map((c) => c.pid).join(" ");
    logger.error(
      { mySha, conflicts },
      `Refusing to start — ${conflicts.length} other worker(s) on mismatched gitSha. ` +
        `Kill first: kill ${killCmd}  (or: pnpm dev:restart)`,
    );
    exit(2);
    return; // unreachable in prod; test injection returns
  }

  await redis.set(
    `${WORKER_SINGLETON_KEY_PREFIX}${myPid}`,
    mySha,
    "EX",
    WORKER_SINGLETON_KEY_TTL_SEC,
  );
  logger.info(
    { myPid, mySha, ttlSec: WORKER_SINGLETON_KEY_TTL_SEC },
    "Worker singleton guard — registered as sole worker",
  );
}

/** Clear our per-pid key on shutdown. Called from the SIGTERM
 *  handler in `worker/src/index.ts` alongside `releaseAllHeldLocks`.
 *  Best-effort — a redis hiccup must not block process exit. */
export async function releaseSoleWorker(redis: Redis): Promise<void> {
  await redis.del(`${WORKER_SINGLETON_KEY_PREFIX}${process.pid}`);
}

/** Refresh our per-pid key on the existing heartbeat cadence
 *  (called from `workerHealth.writeHealthSnapshot`). Re-uses the same
 *  TTL so the key auto-expires within 3 missed cycles. */
export async function refreshSoleWorkerKey(redis: Redis): Promise<void> {
  await redis.set(
    `${WORKER_SINGLETON_KEY_PREFIX}${process.pid}`,
    gitShaShort(),
    "EX",
    WORKER_SINGLETON_KEY_TTL_SEC,
  );
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
