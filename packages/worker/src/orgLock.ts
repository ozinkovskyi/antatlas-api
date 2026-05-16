import IORedis from "ioredis";
import { config } from "./config.js";

// Exported so other worker modules (`workerHealth.ts`) can write
// non-lock keys without spinning up a second IORedis connection.
export const redis = new IORedis({
  host: config.REDIS_HOST,
  port: config.REDIS_PORT,
  maxRetriesPerRequest: null,
});

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface OrgLockOptions {
  ttlMs?: number;
}

// S3.3 — lowered from 10min to 2min. A worker process should never
// legitimately hold an org-lock longer than ~3min (worst-case full
// ingest of 6 repos + 26 pages in dogfooding completed in <3min). The
// 2-min floor sets the WORST-CASE orphan window when SIGKILL fires
// without SIGTERM; SIGTERM hook (`releaseAllHeldLocks`) makes the
// normal-shutdown window 0.
const DEFAULT_TTL_MS = 2 * 60 * 1000;

// S3.3 — process-level registry of locks we currently hold. Populated
// by `acquireOrgLock` on success, cleared by `releaseOrgLock`. Used
// by the SIGTERM hook in `worker/src/index.ts` to release everything
// before exit — prevents the "10-min phantom-lock window after restart"
// failure mode where queued jobs all hit the lock-busy retry cap.
const heldLocks = new Map<string, string>();

export async function acquireOrgLock(
  orgId: string,
  scope: string,
  options: OrgLockOptions = {},
): Promise<string | null> {
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  const key = `orglock:${scope}:${orgId}`;
  const result = await redis.set(key, token, "PX", ttl, "NX");
  if (result === "OK") {
    heldLocks.set(key, token);
    return token;
  }
  return null;
}

export async function releaseOrgLock(orgId: string, scope: string, token: string): Promise<void> {
  const key = `orglock:${scope}:${orgId}`;
  await redis.eval(RELEASE_SCRIPT, 1, key, token);
  // Only clear the registry entry if we still own the token. A different
  // token at the same key would indicate another process re-acquired
  // after our TTL expired — we'd corrupt the other process's registry
  // entry by clearing ours unconditionally.
  if (heldLocks.get(key) === token) {
    heldLocks.delete(key);
  }
}

// S3.3 — invoked by the worker's SIGTERM/SIGINT hook. Releases EVERY
// lock this process currently holds. Best-effort: a single failed
// release shouldn't block the others, so we settle on Promise.allSettled
// and log + move on. Returns the count released so the caller can log it.
export async function releaseAllHeldLocks(): Promise<number> {
  const entries = [...heldLocks.entries()];
  if (entries.length === 0) return 0;
  await Promise.allSettled(
    entries.map(([key, token]) =>
      redis.eval(RELEASE_SCRIPT, 1, key, token).catch(() => {
        // Swallow per-release errors — releaseAll is best-effort
        // shutdown hygiene, not a critical path.
      }),
    ),
  );
  heldLocks.clear();
  return entries.length;
}

/** Test-only — number of locks currently held by this process. */
export function heldLocksCount(): number {
  return heldLocks.size;
}

export type LockedResult<T> = { acquired: true; value: T } | { acquired: false };

export async function withOrgLock<T>(
  orgId: string,
  scope: string,
  fn: () => Promise<T>,
  options: OrgLockOptions = {},
): Promise<LockedResult<T>> {
  const token = await acquireOrgLock(orgId, scope, options);
  if (!token) return { acquired: false };
  try {
    const value = await fn();
    return { acquired: true, value };
  } finally {
    await releaseOrgLock(orgId, scope, token);
  }
}
