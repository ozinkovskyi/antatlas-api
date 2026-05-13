// F3 (B3) — production-grade TokenLedger backed by Redis.
//
// Storage scheme: one Redis sorted set per org, keyed `drafter:tokens:<orgId>`.
//   • Member: `${ts}:${tokens}:${nonce}` — encodes timestamp + tokens used.
//     The nonce makes the member unique even when two records share a
//     timestamp (sorted sets require unique members).
//   • Score: the timestamp in milliseconds (for ZRANGEBYSCORE window queries).
//
// `totalInWindow` opportunistically drops entries older than the window
// cutoff (ZREMRANGEBYSCORE) before summing — this keeps key size bounded
// to the active window without needing a separate cleanup job.
//
// SOLID notes:
//   • Liskov — RedisTokenLedger implements the same TokenLedger contract
//     as InMemoryTokenLedger (A2). The drafter doesn't know which it
//     received.
//   • Single Responsibility — this class does ledger I/O only. No drafter
//     orchestration, no LLM concern.
//   • Dependency Inversion — accepts an `IORedis`-shaped client; tests
//     can inject a mock.

import type { Redis } from "ioredis";
import type { TokenLedger } from "./proposalDrafterUtils.js";

/** Minimal interface we need from the Redis client. Lets us mock without
 *  depending on the full ioredis surface in tests. */
export interface RedisClient {
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrangebyscore(key: string, min: number, max: number): Promise<string[]>;
  zremrangebyscore(key: string, min: number, max: string | number): Promise<unknown>;
}

const KEY_PREFIX = "drafter:tokens:";

export class RedisTokenLedger implements TokenLedger {
  constructor(private readonly redis: RedisClient) {}

  async recordUsage(orgId: string, tokens: number, at: Date = new Date()): Promise<void> {
    if (tokens <= 0) return;                  // no-op; defensive
    const ts = at.getTime();
    const nonce = Math.random().toString(36).slice(2, 10);
    const member = `${ts}:${tokens}:${nonce}`;
    await this.redis.zadd(keyFor(orgId), ts, member);
  }

  async totalInWindow(
    orgId: string,
    windowMs: number,
    now: Date = new Date(),
  ): Promise<number> {
    const nowMs = now.getTime();
    const cutoff = nowMs - windowMs;
    // Opportunistic pruning of out-of-window members keeps key size bounded.
    // ZREMRANGEBYSCORE with "-inf" → cutoff-1 covers historical entries.
    if (cutoff > 0) {
      await this.redis.zremrangebyscore(keyFor(orgId), 0, cutoff - 1);
    }
    const members = await this.redis.zrangebyscore(keyFor(orgId), cutoff, nowMs);
    let total = 0;
    for (const m of members) {
      total += parseTokensFromMember(m);
    }
    return total;
  }
}

/** Exported for unit-test introspection only. */
export function keyFor(orgId: string): string {
  return `${KEY_PREFIX}${orgId}`;
}

/** Pull the `tokens` slot out of a `ts:tokens:nonce` member encoding.
 *  Returns 0 on any parse problem — defensive against future format drift. */
export function parseTokensFromMember(member: string): number {
  const parts = member.split(":");
  if (parts.length < 3) return 0;
  const n = Number.parseInt(parts[1]!, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Type-narrow helper: cast an ioredis client to the minimal interface
 *  this module needs. ioredis already provides the matching methods. */
export function asLedgerRedis(redis: Redis): RedisClient {
  return redis as unknown as RedisClient;
}
