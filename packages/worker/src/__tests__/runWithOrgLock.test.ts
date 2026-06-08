import { vi, describe, it, expect, beforeEach } from "vitest";
import type { Job, Queue } from "bullmq";

const withOrgLockMock = vi.hoisted(() => vi.fn());

vi.mock("../orgLock.js", () => ({
  withOrgLock: withOrgLockMock,
}));

import {
  runWithOrgLock,
  MAX_LOCK_BUSY_RETRIES,
  DOC_PIPELINE_SCOPE,
  PROPOSAL_PIPELINE_SCOPE,
  LOCK_BUSY_BASE_DELAY_MS,
  LOCK_BUSY_MAX_DELAY_MS,
  nextLockBusyDelayMs,
} from "../runWithOrgLock.js";

function fakeJob(overrides: Partial<Job<{ orgId?: string; _lockBusyRetries?: number }>> = {}): Job<{ orgId?: string; _lockBusyRetries?: number }> {
  return {
    id: "job-1",
    name: "ingest-confluence",
    queueName: "confluence-ingestion",
    data: { orgId: "org-1" },
    ...overrides,
  } as Job<{ orgId?: string; _lockBusyRetries?: number }>;
}

function fakeQueue(): Queue {
  return { add: vi.fn().mockResolvedValue(undefined) } as unknown as Queue;
}

describe("runWithOrgLock — B5.8 lock-busy retry", () => {
  beforeEach(() => {
    withOrgLockMock.mockReset();
  });

  it("runs the handler directly when no orgId is present", async () => {
    const handler = vi.fn(async () => "ok");
    const job = fakeJob({ data: {} });
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: {} },
      handler,
    );
    expect(result).toBe("ok");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(withOrgLockMock).not.toHaveBeenCalled();
  });

  it("returns the handler value when the lock is acquired", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: true, value: 42 });
    const handler = vi.fn();
    const job = fakeJob();
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      handler,
    );
    expect(result).toBe(42);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("re-enqueues with an exponential+jitter delay when the lock is busy (instead of silently dropping)", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const handler = vi.fn();
    const job = fakeJob();
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      handler,
    );
    expect(result).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    // Retry 1: full-jitter window is [0, 5_000). Don't pin the exact value
    // (it's randomized); pin the bounds + the payload increment.
    expect(queue.add).toHaveBeenCalledOnce();
    const [name, payload, opts] = (queue.add as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(name).toBe("ingest-confluence");
    // ATL-046 — enqueue() injects parentRequestId; null here because the
    // synthetic job in this test has no parentRequestId in its data.
    expect(payload).toEqual({ orgId: "org-1", _lockBusyRetries: 1, parentRequestId: null });
    expect(opts.delay).toBeGreaterThanOrEqual(0);
    expect(opts.delay).toBeLessThan(5_000);
  });

  it("increments the retry counter on each re-enqueue", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: 4 } });
    const queue = fakeQueue();
    await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    // Retry 5: exp = 5_000 × 2^4 = 80_000, capped at 60_000.
    expect(queue.add).toHaveBeenCalledOnce();
    const [, payload, opts] = (queue.add as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(payload).toEqual(expect.objectContaining({ _lockBusyRetries: 5 }));
    expect(opts.delay).toBeGreaterThanOrEqual(0);
    expect(opts.delay).toBeLessThan(60_000);
  });

  it("drops the job (no re-enqueue) once retries exceed MAX_LOCK_BUSY_RETRIES", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: MAX_LOCK_BUSY_RETRIES } });
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("drops the job (no re-enqueue) when the queue isn't mapped", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ queueName: "unmapped-queue" });
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  // P0 visibility (2026-05-14): when the dispatcher passes an `onDropped`
  // callback, it MUST be invoked on the silent-drop branch so a sync-state
  // column can be flipped to a user-visible "dropped" state. Without this,
  // the UI keeps showing "Refreshing…" for 30 min until reapStuckSyncs.
  it("invokes onDropped with a reason when retries are exhausted", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: MAX_LOCK_BUSY_RETRIES } });
    const queue = fakeQueue();
    const onDropped = vi.fn().mockResolvedValue(undefined);
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue }, onDropped },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(onDropped).toHaveBeenCalledOnce();
    expect(onDropped.mock.calls[0]![0]).toContain("Lock busy after");
    expect(onDropped.mock.calls[0]![0]).toContain("scope=doc-pipeline");
  });

  it("invokes onDropped with a queue-mapping reason when queue is unknown", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ queueName: "unmapped-queue" });
    const queue = fakeQueue();
    const onDropped = vi.fn().mockResolvedValue(undefined);
    await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue }, onDropped },
      vi.fn(),
    );
    expect(onDropped).toHaveBeenCalledOnce();
    expect(onDropped.mock.calls[0]![0]).toContain("Queue not mapped");
  });

  it("does NOT invoke onDropped on the re-enqueue path (only on final drop)", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: 3 } });
    const queue = fakeQueue();
    const onDropped = vi.fn();
    await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue }, onDropped },
      vi.fn(),
    );
    expect(queue.add).toHaveBeenCalledOnce();
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("does NOT escalate a failing onDropped to a worker crash", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: MAX_LOCK_BUSY_RETRIES } });
    const queue = fakeQueue();
    const onDropped = vi.fn().mockRejectedValue(new Error("DB down"));
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue }, onDropped },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(onDropped).toHaveBeenCalledOnce();
    // No exception propagated — the drop is recorded in logs but the
    // worker keeps running.
  });
});

// Exponential backoff + jitter for lock-busy re-enqueues (2026-05-14 P2).
//
// Pre-fix: fixed 5s × 12 retries (~60s budget) created synchronized retry
// storms on webhook batches and exhausted budget while drafter held the
// proposal scope (3-8 min). New formula: full-jitter exponential capped
// at 60s, 8 retries → worst-case ~5min. The tests below pin the shape +
// invariants so a future refactor can't silently widen drops back open.
describe("nextLockBusyDelayMs (exponential + jitter)", () => {
  // Inject a deterministic random for upper-bound assertions.
  const ONE = () => 0.999999;
  const ZERO = () => 0;

  it("exports the documented constants", () => {
    expect(LOCK_BUSY_BASE_DELAY_MS).toBe(5_000);
    expect(LOCK_BUSY_MAX_DELAY_MS).toBe(60_000);
    expect(MAX_LOCK_BUSY_RETRIES).toBe(8);
  });

  it("upper bound is base × 2^(retries-1), capped at 60_000", () => {
    // randFn=0.999999 → floor(0.999999 × upper) ≈ upper-1, so the bound is testable.
    expect(nextLockBusyDelayMs(1, ONE)).toBe(4_999);   // upper = 5_000
    expect(nextLockBusyDelayMs(2, ONE)).toBe(9_999);   // upper = 10_000
    expect(nextLockBusyDelayMs(3, ONE)).toBe(19_999);  // upper = 20_000
    expect(nextLockBusyDelayMs(4, ONE)).toBe(39_999);  // upper = 40_000
    expect(nextLockBusyDelayMs(5, ONE)).toBe(59_999);  // upper = min(60_000, 80_000)
    expect(nextLockBusyDelayMs(6, ONE)).toBe(59_999);  // capped
    expect(nextLockBusyDelayMs(MAX_LOCK_BUSY_RETRIES, ONE)).toBe(59_999); // capped
  });

  it("lower bound is always 0 (full jitter, not partial)", () => {
    for (const r of [1, 2, 3, 5, 8, 20]) {
      expect(nextLockBusyDelayMs(r, ZERO)).toBe(0);
    }
  });

  it("worst-case total wait across all retries is ~5 minutes", () => {
    // Sum of upper bounds — the absolute ceiling, not a typical run.
    let total = 0;
    for (let r = 1; r <= MAX_LOCK_BUSY_RETRIES; r++) {
      total += nextLockBusyDelayMs(r, ONE);
    }
    // 4_999 + 9_999 + 19_999 + 39_999 + 59_999 × 4 = 314_992 ms ≈ 5min 15s
    expect(total).toBeGreaterThanOrEqual(300_000);  // ≥ 5 min
    expect(total).toBeLessThan(360_000);            // < 6 min
  });

  it("never returns a value at or above the per-retry upper bound", () => {
    // Quick property check: 1000 calls per retry level stay strictly below upper.
    for (const retries of [1, 2, 5, MAX_LOCK_BUSY_RETRIES]) {
      const upper = Math.min(LOCK_BUSY_MAX_DELAY_MS, LOCK_BUSY_BASE_DELAY_MS * 2 ** (retries - 1));
      for (let i = 0; i < 1000; i++) {
        const v = nextLockBusyDelayMs(retries);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThan(upper);
      }
    }
  });

  it("spreads jitter across the full window (variance check, not just bounds)", () => {
    // For retry=3 (upper=20_000), 1000 calls should cover >50% of the range.
    // Pure-rejection failure mode (all values clustered) would surface here.
    const samples: number[] = [];
    for (let i = 0; i < 1000; i++) samples.push(nextLockBusyDelayMs(3));
    const min = Math.min(...samples);
    const max = Math.max(...samples);
    expect(max - min).toBeGreaterThan(10_000);  // >50% of [0, 20_000) range
  });

  it("returns 0 for retries < 1 (defensive — caller should never pass this)", () => {
    expect(nextLockBusyDelayMs(0)).toBe(0);
    expect(nextLockBusyDelayMs(-1)).toBe(0);
  });
});

// Contract pin for the 2026-05-14 P0 fix: the drafter ran under
// DOC_PIPELINE_SCOPE before this change, which let a 3-8min Claude call
// block ingest/link/compute and silently drop the refresh job after the
// 12-retry exhaust window. Splitting drafter+writeback into their own
// scope is the unblocker. If a future refactor collapses them back, this
// regression test fires.
describe("scope constants", () => {
  it("drafter scope is distinct from refresh-chain scope (P0 2026-05-14 split)", () => {
    expect(PROPOSAL_PIPELINE_SCOPE).not.toBe(DOC_PIPELINE_SCOPE);
    expect(PROPOSAL_PIPELINE_SCOPE).toBe("proposal-pipeline");
    expect(DOC_PIPELINE_SCOPE).toBe("doc-pipeline");
  });
});
