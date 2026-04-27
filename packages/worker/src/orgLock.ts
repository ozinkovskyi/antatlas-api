import IORedis from "ioredis";
import { config } from "./config.js";

const redis = new IORedis({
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

const DEFAULT_TTL_MS = 10 * 60 * 1000;

export async function acquireOrgLock(
  orgId: string,
  scope: string,
  options: OrgLockOptions = {},
): Promise<string | null> {
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  const key = `orglock:${scope}:${orgId}`;
  const result = await redis.set(key, token, "PX", ttl, "NX");
  return result === "OK" ? token : null;
}

export async function releaseOrgLock(orgId: string, scope: string, token: string): Promise<void> {
  const key = `orglock:${scope}:${orgId}`;
  await redis.eval(RELEASE_SCRIPT, 1, key, token);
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
