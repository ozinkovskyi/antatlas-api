import { vi, describe, it, expect, beforeEach } from "vitest";

// S4.1 — sweep orphan iteration keys before upsertJobScheduler.
// Today's session hit a 30-min manual recovery because BullMQ's
// `removeJobScheduler` doesn't clean iteration job keys; 55 orphan
// `bull:github-ingestion:repeat:nightly-*:<ts>` entries blocked
// every worker boot until manual redis-cli del. This test pins:
//   1. The SCAN+DEL is scoped to a single schedulerId — won't nuke
//      unrelated keys.
//   2. setupScheduler is idempotent — repeat boots with seeded
//      orphan keys don't throw.

const sharedStore = vi.hoisted(() => new Map<string, string>());

const redisMock = vi.hoisted(() => ({
  scanStream: vi.fn((opts: { match: string; count: number }) => {
    const store = (globalThis as unknown as { __schedStore: Map<string, string> }).__schedStore;
    const regex = new RegExp("^" + opts.match.replace(/\*/g, ".*") + "$");
    const matches = Array.from(store.keys()).filter((k) => regex.test(k));
    // Async-iterable that yields one batch (matches our function's
    // for-await loop). Empty array if no matches.
    return {
      async *[Symbol.asyncIterator]() {
        if (matches.length > 0) yield matches;
      },
    };
  }),
  del: vi.fn(async (...keys: string[]) => {
    const store = (globalThis as unknown as { __schedStore: Map<string, string> }).__schedStore;
    let deleted = 0;
    for (const k of keys) {
      if (store.delete(k)) deleted += 1;
    }
    return deleted;
  }),
}));

const queueClientPromise = vi.hoisted(() => Promise.resolve(redisMock));
const upsertJobSchedulerMock = vi.hoisted(() => vi.fn(async () => undefined));
const removeJobSchedulerMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation((name: string) => ({
    name,
    client: queueClientPromise,
    upsertJobScheduler: upsertJobSchedulerMock,
    removeJobScheduler: removeJobSchedulerMock,
  })),
}));

(globalThis as unknown as { __schedStore: Map<string, string> }).__schedStore = sharedStore;

import { Queue } from "bullmq";
import { clearOrphanIterations, setupScheduler } from "../scheduler.js";

describe("clearOrphanIterations (S4.1)", () => {
  beforeEach(() => {
    sharedStore.clear();
    redisMock.scanStream.mockClear();
    redisMock.del.mockClear();
  });

  it("deletes every iteration key matching bull:<queue>:repeat:<id>:* and reports the count", async () => {
    sharedStore.set("bull:github-ingestion:repeat:nightly-sync:1000", "{}");
    sharedStore.set("bull:github-ingestion:repeat:nightly-sync:2000", "{}");
    sharedStore.set("bull:github-ingestion:repeat:nightly-sync:3000", "{}");

    const queue = new Queue("github-ingestion", { connection: { host: "h", port: 1 } });
    const deleted = await clearOrphanIterations(queue, "nightly-sync");

    expect(deleted).toBe(3);
    expect(sharedStore.size).toBe(0);
    expect(redisMock.scanStream).toHaveBeenCalledWith(
      expect.objectContaining({ match: "bull:github-ingestion:repeat:nightly-sync:*" }),
    );
  });

  it("leaves keys for OTHER schedulers / queues untouched (regression guard against over-greedy pattern)", async () => {
    sharedStore.set("bull:github-ingestion:repeat:nightly-sync:1000", "orphan");
    // Different scheduler under same queue — must NOT be deleted.
    sharedStore.set("bull:github-ingestion:repeat:nightly-retention-reap:5000", "preserve");
    // Different queue entirely — must NOT be deleted.
    sharedStore.set("bull:confluence-ingestion:repeat:nightly-sync:1000", "preserve");
    // Non-repeat key — must NOT be deleted.
    sharedStore.set("bull:github-ingestion:active", "preserve");

    const queue = new Queue("github-ingestion", { connection: { host: "h", port: 1 } });
    const deleted = await clearOrphanIterations(queue, "nightly-sync");

    expect(deleted).toBe(1);
    expect(sharedStore.has("bull:github-ingestion:repeat:nightly-retention-reap:5000")).toBe(true);
    expect(sharedStore.has("bull:confluence-ingestion:repeat:nightly-sync:1000")).toBe(true);
    expect(sharedStore.has("bull:github-ingestion:active")).toBe(true);
  });

  it("is a no-op when nothing matches (first-boot case)", async () => {
    const queue = new Queue("github-ingestion", { connection: { host: "h", port: 1 } });
    const deleted = await clearOrphanIterations(queue, "nightly-sync");
    expect(deleted).toBe(0);
    expect(redisMock.del).not.toHaveBeenCalled();
  });
});

describe("setupScheduler idempotency (S4.1)", () => {
  beforeEach(() => {
    sharedStore.clear();
    upsertJobSchedulerMock.mockClear();
    removeJobSchedulerMock.mockClear();
    redisMock.scanStream.mockClear();
    redisMock.del.mockClear();
  });

  it("does not throw when seeded with orphan iteration keys (the actual recovery case)", async () => {
    // Seed the failure mode: 55 orphan iteration keys (mirrors what
    // we found in redis today after a series of SIGKILL'd boots).
    for (let i = 0; i < 30; i++) {
      sharedStore.set(`bull:github-ingestion:repeat:nightly-sync:${1_000_000 + i}`, "{}");
    }
    for (let i = 0; i < 25; i++) {
      sharedStore.set(`bull:github-ingestion:repeat:nightly-retention-reap:${2_000_000 + i}`, "{}");
    }
    expect(sharedStore.size).toBe(55);

    await expect(setupScheduler({ host: "h", port: 1 })).resolves.not.toThrow();

    // Sweep cleared everything; upserts ran.
    expect(sharedStore.size).toBe(0);
    expect(upsertJobSchedulerMock).toHaveBeenCalledTimes(2);
  });

  it("calls removeJobScheduler + clearOrphanIterations + upsertJobScheduler for each scheduler", async () => {
    await setupScheduler({ host: "h", port: 1 });
    // Three scheduler IDs are cleaned up on every boot (nightly-sync,
    // nightly-retention-reap, local-polling-fallback) so a previous
    // boot's entries don't accumulate even when the local-polling
    // fallback is later turned off. Only 2 upserts because
    // ENABLE_LOCAL_POLLING_FALLBACK is unset in this test env.
    expect(removeJobSchedulerMock).toHaveBeenCalledTimes(3);
    expect(redisMock.scanStream).toHaveBeenCalledTimes(3);
    expect(upsertJobSchedulerMock).toHaveBeenCalledTimes(2);
  });

  it("running setupScheduler twice in succession stays clean (no accumulating state)", async () => {
    await setupScheduler({ host: "h", port: 1 });
    sharedStore.clear();
    await expect(setupScheduler({ host: "h", port: 1 })).resolves.not.toThrow();
  });
});
