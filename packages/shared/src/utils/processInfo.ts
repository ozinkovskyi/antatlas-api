// S3.4 — process-introspection helpers used by both the worker's
// boot-time redis health write and the API's /health/worker reader.
// Stays in `shared` so any package can use it without duplicating the
// .git resolution logic.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let cachedGitSha: string | null = null;

/**
 * Resolves the current git commit short-SHA by walking up from this
 * module to find `.git/HEAD`, then dereferencing if it points at a
 * branch ref. Returns "unknown" on any failure (.git missing, binary
 * commit boundary, etc.). Cached per-process — git state at boot
 * doesn't change without a restart.
 *
 * Used to surface deploy-version in `/health/worker`. NOT a security
 * boundary — clients should not treat this as authoritative; it's a
 * deploy-skew triage signal only.
 */
export function gitShaShort(): string {
  if (cachedGitSha !== null) return cachedGitSha;
  try {
    // Walk up from this file's dir until we find .git or hit the root.
    // Works regardless of whether code runs from packages/shared/src
    // (dev) or packages/shared/dist (built).
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++) {
      try {
        const head = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
        if (head.startsWith("ref: ")) {
          const refPath = head.slice("ref: ".length);
          const sha = readFileSync(join(dir, ".git", refPath), "utf8").trim();
          cachedGitSha = sha.slice(0, 7);
          return cachedGitSha;
        }
        // Detached HEAD — sha lives directly in HEAD.
        cachedGitSha = head.slice(0, 7);
        return cachedGitSha;
      } catch {
        // .git not in this dir; walk up.
        const parent = resolve(dir, "..");
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch {
    // Fall through to "unknown".
  }
  cachedGitSha = "unknown";
  return cachedGitSha;
}

/**
 * Redis key the worker writes on boot + clears on SIGTERM. API reads it
 * to surface deploy state. Shared so both sides agree on the key name.
 */
export const WORKER_HEALTH_KEY = "antatlas:worker:health";

/**
 * API process identity. Captured once at module-load — the API
 * doesn't heartbeat (its identity surfaces via "is the HTTP
 * endpoint responding"). Used only for deploy-skew detection
 * (compare `gitSha` to the worker's).
 */
export interface ApiHealthRecord {
  pid: number;
  gitSha: string;
  startedAt: string;
}

/**
 * The redis health record the worker publishes every
 * HEARTBEAT_INTERVAL_MS (~30s) with a TTL of ~90s (3× cycle).
 *
 * `bootedAt` is fixed at process start — same as the prior
 * "startedAt" but renamed for honesty about what it means.
 * `lastHeartbeatAt` is the field the UI should derive liveness
 * from: a value older than ~90s implies the key has expired and
 * the API will surface `worker: null`. The key auto-expiring is
 * the trust mechanism — a SIGKILL'd worker can't lie about being
 * alive longer than the TTL window.
 *
 * `lastJobCompletedAt` / `waitingCount` aggregate across the
 * doc-pipeline queues (confluence-ingest, freshness, llm-analysis).
 * Together they let an operator distinguish "alive + idle" from
 * "alive + backed up" from "alive but no recent completion ⇒
 * probably wedged".
 */
export interface WorkerHealthRecord {
  pid: number;
  gitSha: string;
  bootedAt: string;
  lastHeartbeatAt: string;
  lastJobCompletedAt: string | null;
  waitingCount: number;
}
