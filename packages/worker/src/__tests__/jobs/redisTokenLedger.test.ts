import { describe, it, expect, beforeEach } from "vitest";
import {
  RedisTokenLedger,
  keyFor,
  parseTokensFromMember,
  type RedisClient,
} from "../../jobs/redisTokenLedger.js";

// F3 (B3) — RedisTokenLedger unit tests with an in-memory fake Redis.
//
// We don't mock ioredis directly because the real client's API has many
// optional overloads we don't care about. Instead we mock the MINIMAL
// `RedisClient` interface the ledger depends on — same Dependency
// Inversion pattern as the drafter's DrafterContext.

class FakeRedis implements RedisClient {
  /** Each key holds a list of (score, member) pairs. Sorted on read. */
  private store = new Map<string, { score: number; member: string }[]>();

  async zadd(key: string, score: number, member: string): Promise<unknown> {
    const list = this.store.get(key) ?? [];
    // Sorted-set semantics: members are unique. If the member already exists,
    // updating its score replaces. We don't strictly need that here because
    // the ledger uses a nonce, but defensive correctness matters.
    const idx = list.findIndex((e) => e.member === member);
    if (idx >= 0) list[idx] = { score, member };
    else list.push({ score, member });
    this.store.set(key, list);
    return "OK";
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const list = this.store.get(key) ?? [];
    return list
      .filter((e) => e.score >= min && e.score <= max)
      .sort((a, b) => a.score - b.score)
      .map((e) => e.member);
  }

  async zremrangebyscore(key: string, min: number, max: string | number): Promise<unknown> {
    const maxNum = typeof max === "number" ? max : Number.parseFloat(max);
    const list = this.store.get(key) ?? [];
    const before = list.length;
    const kept = list.filter((e) => !(e.score >= min && e.score <= maxNum));
    this.store.set(key, kept);
    return before - kept.length;
  }

  /** Test introspection helper — never used in production code. */
  size(key: string): number {
    return this.store.get(key)?.length ?? 0;
  }
}

describe("keyFor", () => {
  it("namespaces under the drafter:tokens: prefix", () => {
    expect(keyFor("org-1")).toBe("drafter:tokens:org-1");
  });

  it("is collision-free across orgs", () => {
    expect(keyFor("a")).not.toBe(keyFor("b"));
  });
});

describe("parseTokensFromMember", () => {
  it("extracts the tokens slot from a 3-part member", () => {
    expect(parseTokensFromMember("1234567890:500:abc123")).toBe(500);
  });

  it("returns 0 on malformed members (defensive)", () => {
    expect(parseTokensFromMember("garbage")).toBe(0);
    expect(parseTokensFromMember("123:abc:nonce")).toBe(0);
    expect(parseTokensFromMember("")).toBe(0);
  });

  it("returns 0 on negative or zero token slots (sanity)", () => {
    expect(parseTokensFromMember("123:-50:nonce")).toBe(0);
    expect(parseTokensFromMember("123:0:nonce")).toBe(0);
  });
});

describe("RedisTokenLedger", () => {
  let redis: FakeRedis;
  let ledger: RedisTokenLedger;

  beforeEach(() => {
    redis = new FakeRedis();
    ledger = new RedisTokenLedger(redis);
  });

  it("reports zero for an org that has never recorded usage", async () => {
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000);
    expect(total).toBe(0);
  });

  it("records a single usage and reads it back", async () => {
    await ledger.recordUsage("org-1", 500, new Date("2026-05-13T12:00:00Z"));
    const total = await ledger.totalInWindow(
      "org-1",
      60 * 60 * 1000,
      new Date("2026-05-13T12:30:00Z"),
    );
    expect(total).toBe(500);
  });

  it("sums multiple usages within the window", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    await ledger.recordUsage("org-1", 100, now);
    await ledger.recordUsage("org-1", 250, now);
    await ledger.recordUsage("org-1", 800, now);
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000, now);
    expect(total).toBe(1150);
  });

  it("excludes usages older than the window cutoff", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000);
    await ledger.recordUsage("org-1", 999, twoHoursAgo);  // outside
    await ledger.recordUsage("org-1", 100, tenMinAgo);    // inside
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000, now);
    expect(total).toBe(100);
  });

  it("prunes entries older than the cutoff opportunistically on each query", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000);
    await ledger.recordUsage("org-1", 999, twoHoursAgo);
    await ledger.recordUsage("org-1", 100, tenMinAgo);
    expect(redis.size(keyFor("org-1"))).toBe(2);

    await ledger.totalInWindow("org-1", 60 * 60 * 1000, now);

    // The 2-hour-old entry should be GONE post-query.
    expect(redis.size(keyFor("org-1"))).toBe(1);
  });

  it("isolates org-1 usage from org-2 usage", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    await ledger.recordUsage("org-1", 500, now);
    await ledger.recordUsage("org-2", 700, now);
    expect(await ledger.totalInWindow("org-1", 60 * 60 * 1000, now)).toBe(500);
    expect(await ledger.totalInWindow("org-2", 60 * 60 * 1000, now)).toBe(700);
  });

  it("treats zero or negative recordUsage as a no-op (defensive)", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    await ledger.recordUsage("org-1", 0, now);
    await ledger.recordUsage("org-1", -5, now);
    expect(redis.size(keyFor("org-1"))).toBe(0);
    expect(await ledger.totalInWindow("org-1", 60 * 60 * 1000, now)).toBe(0);
  });

  it("handles two records at the same timestamp via the nonce slot (no member collision)", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    // Two recordUsage calls at the exact same `at` should produce DIFFERENT
    // members thanks to the nonce — otherwise the second would overwrite
    // the first in the sorted set.
    await ledger.recordUsage("org-1", 100, now);
    await ledger.recordUsage("org-1", 200, now);
    expect(redis.size(keyFor("org-1"))).toBe(2);
    expect(await ledger.totalInWindow("org-1", 60 * 60 * 1000, now)).toBe(300);
  });
});
