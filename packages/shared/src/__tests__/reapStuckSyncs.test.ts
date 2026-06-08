import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  reapStuckSyncs,
  reapStuckSyncJobs,
  runReaperLoop,
  STUCK_SYNC_JOB_AFTER_MS,
} from "../sync/reapStuckSyncs.js";
import type { PrismaClient } from "@prisma/client";
import type { RefreshLifecycle } from "../refresh/RefreshLifecycle.js";

function fakePrismaSyncJob(updateManyResult: { count: number }) {
  const updateMany = vi.fn().mockResolvedValue(updateManyResult);
  const prisma = {
    syncJob: { updateMany },
  } as unknown as PrismaClient;
  return { prisma, updateMany };
}

describe("reapStuckSyncs (ATL-058 deprecated stub)", () => {
  // The Confluence-side reaper became a no-op when the 8
  // ConfluenceConnection.sync* columns were dropped in migration
  // 20260608170000. Kept as an export for callers we haven't torn out
  // yet; these tests pin the no-op contract so a regression that
  // re-introduces a Prisma call surfaces immediately.

  it("returns reaped:0 without touching prisma", async () => {
    const prismaCalls = vi.fn();
    const prisma = new Proxy(
      {},
      {
        get: () => {
          prismaCalls();
          return {};
        },
      },
    ) as unknown as PrismaClient;
    const result = await reapStuckSyncs(prisma);
    expect(result).toEqual({ reaped: 0 });
    expect(prismaCalls).not.toHaveBeenCalled();
  });

  it("ignores stuckAfterMs override (still no-op)", async () => {
    const prisma = {} as unknown as PrismaClient;
    const result = await reapStuckSyncs(prisma, { stuckAfterMs: 60_000 });
    expect(result).toEqual({ reaped: 0 });
  });
});

describe("reapStuckSyncJobs (P3.B.4)", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("targets only status='active' rows older than the default threshold", async () => {
    const { prisma, updateMany } = fakePrismaSyncJob({ count: 0 });
    const now = Date.now();
    await reapStuckSyncJobs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.where.status).toBe("active");
    const cutoff: Date = call.where.startedAt.lt;
    const elapsedMs = now - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(STUCK_SYNC_JOB_AFTER_MS - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(STUCK_SYNC_JOB_AFTER_MS + 1000);
  });

  it("marks reaped rows as failed with worker_restart-flavored error and a completedAt timestamp", async () => {
    const { prisma, updateMany } = fakePrismaSyncJob({ count: 2 });
    await reapStuckSyncJobs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.data.status).toBe("failed");
    expect(call.data.error).toMatch(/abandoned|restart/i);
    expect(call.data.completedAt).toBeInstanceOf(Date);
  });

  it("returns the number of rows reaped from updateMany.count", async () => {
    const { prisma } = fakePrismaSyncJob({ count: 5 });
    const result = await reapStuckSyncJobs(prisma);
    expect(result).toEqual({ reaped: 5 });
  });

  it("returns reaped:0 when no rows are stuck", async () => {
    const { prisma } = fakePrismaSyncJob({ count: 0 });
    const result = await reapStuckSyncJobs(prisma);
    expect(result).toEqual({ reaped: 0 });
  });

  it("honours a custom stuckAfterMs override (e.g. tighter dev threshold)", async () => {
    const { prisma, updateMany } = fakePrismaSyncJob({ count: 0 });
    const now = Date.now();
    await reapStuckSyncJobs(prisma, { stuckAfterMs: 5 * 60_000 });
    const call = updateMany.mock.calls[0]![0];
    const cutoff: Date = call.where.startedAt.lt;
    const elapsedMs = now - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(5 * 60_000 + 1000);
  });

  it("does NOT touch status='done' / status='failed' rows (where-guard)", async () => {
    // Sanity check that the reaper's filter only includes status='active'.
    // A buggy filter (e.g. dropping the status check) would silently
    // overwrite completed sync history.
    const { prisma, updateMany } = fakePrismaSyncJob({ count: 0 });
    await reapStuckSyncJobs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.where.status).toBe("active");
    expect(Object.keys(call.where).sort()).toEqual(["startedAt", "status"]);
  });
});

describe("runReaperLoop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fakeLifecycle(reaped: number): { lifecycle: RefreshLifecycle; reconcile: ReturnType<typeof vi.fn> } {
    const reconcile = vi.fn().mockResolvedValue({ reaped });
    const lifecycle = { reconcile } as unknown as RefreshLifecycle;
    return { lifecycle, reconcile };
  }

  it("calls lifecycle.reconcile() on every tick", async () => {
    const { lifecycle, reconcile } = fakeLifecycle(0);
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(3500);
    expect(reconcile).toHaveBeenCalledTimes(3);
    stop();
  });

  it("fires onSweep ONLY when at least one row was reaped", async () => {
    const { lifecycle } = fakeLifecycle(0);
    const onSweep = vi.fn();
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000, onSweep });
    await vi.advanceTimersByTimeAsync(1500);
    expect(onSweep).not.toHaveBeenCalled();
    stop();
  });

  it("fires onSweep when reconcile finds zombies", async () => {
    const { lifecycle } = fakeLifecycle(2);
    const onSweep = vi.fn();
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000, onSweep });
    await vi.advanceTimersByTimeAsync(1500);
    expect(onSweep).toHaveBeenCalledWith({ reaped: 2 });
    stop();
  });

  it("forwards stuckAfterMs override to lifecycle.reconcile()", async () => {
    const { lifecycle, reconcile } = fakeLifecycle(0);
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000, stuckAfterMs: 90_000 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(reconcile).toHaveBeenCalledWith({ stuckAfterMs: 90_000 });
    stop();
  });

  it("isolates errors per-tick so one reconcile failure doesn't kill the loop", async () => {
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient pg error"))
      .mockResolvedValue({ reaped: 0 });
    const lifecycle = { reconcile } as unknown as RefreshLifecycle;
    const onError = vi.fn();
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000, onError });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onError).toHaveBeenCalledTimes(1);
    // Subsequent tick still ran — loop did not die.
    expect(reconcile).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stop() prevents further ticks", async () => {
    const { lifecycle, reconcile } = fakeLifecycle(0);
    const stop = runReaperLoop(lifecycle, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(reconcile).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });
});
