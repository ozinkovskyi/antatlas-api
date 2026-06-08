import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  reapStuckSyncs,
  reapStuckSyncJobs,
  runReaperLoop,
  STUCK_SYNC_AFTER_MS,
  STUCK_SYNC_JOB_AFTER_MS,
} from "../sync/reapStuckSyncs.js";
import type { PrismaClient } from "@prisma/client";

function fakePrisma(updateManyResult: { count: number }) {
  const updateMany = vi.fn().mockResolvedValue(updateManyResult);
  const prisma = {
    confluenceConnection: { updateMany },
  } as unknown as PrismaClient;
  return { prisma, updateMany };
}

function fakePrismaSyncJob(updateManyResult: { count: number }) {
  const updateMany = vi.fn().mockResolvedValue(updateManyResult);
  const prisma = {
    syncJob: { updateMany },
  } as unknown as PrismaClient;
  return { prisma, updateMany };
}

describe("reapStuckSyncs", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("targets only in-flight rows older than the threshold", async () => {
    const { prisma, updateMany } = fakePrisma({ count: 0 });
    const now = Date.now();
    await reapStuckSyncs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.where.syncStage.in).toEqual(["ingesting", "linking", "computing"]);
    const cutoff: Date = call.where.syncStartedAt.lt;
    const elapsedMs = now - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(STUCK_SYNC_AFTER_MS - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(STUCK_SYNC_AFTER_MS + 1000);
  });

  it("marks reaped rows as dropped, clears cancel signal, and stamps an explanatory error", async () => {
    const { prisma, updateMany } = fakePrisma({ count: 3 });
    await reapStuckSyncs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.data.syncStage).toBe("dropped");
    expect(call.data.syncError).toMatch(/abandoned/i);
    expect(call.data.syncFinishedAt).toBeInstanceOf(Date);
    // Critical: a zombie chain leaves syncCancelRequestedAt set after a
    // user clicks Cancel — without this clear, the UI pins
    // "Cancelling…" forever because the predicate is
    // `syncStage in_flight && syncCancelRequestedAt != null`. Clearing
    // both fields is what makes the reaper actually un-stick the UI.
    expect(call.data.syncCancelRequestedAt).toBeNull();
  });

  it("returns the number of rows reaped from updateMany.count", async () => {
    const { prisma } = fakePrisma({ count: 7 });
    const result = await reapStuckSyncs(prisma);
    expect(result).toEqual({ reaped: 7 });
  });

  it("returns reaped:0 when no rows are stuck", async () => {
    const { prisma } = fakePrisma({ count: 0 });
    const result = await reapStuckSyncs(prisma);
    expect(result).toEqual({ reaped: 0 });
  });

  it("honours a custom stuckAfterMs override", async () => {
    const { prisma, updateMany } = fakePrisma({ count: 0 });
    const now = Date.now();
    await reapStuckSyncs(prisma, { stuckAfterMs: 60_000 });
    const call = updateMany.mock.calls[0]![0];
    const cutoff: Date = call.where.syncStartedAt.lt;
    const elapsedMs = now - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000 - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(60_000 + 1000);
  });
});

describe("reapStuckSyncJobs (P3.B.4)", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("targets only status='active' rows older than the 60-min default threshold", async () => {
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

  function combinedFakePrisma(cfCount: number, sjCount: number) {
    const cfUpdate = vi.fn().mockResolvedValue({ count: cfCount });
    const sjUpdate = vi.fn().mockResolvedValue({ count: sjCount });
    const prisma = {
      confluenceConnection: { updateMany: cfUpdate },
      syncJob: { updateMany: sjUpdate },
    } as unknown as PrismaClient;
    return { prisma, cfUpdate, sjUpdate };
  }

  it("calls both reapers on every tick", async () => {
    const { prisma, cfUpdate, sjUpdate } = combinedFakePrisma(0, 0);
    const stop = runReaperLoop(prisma, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(3500);
    expect(cfUpdate).toHaveBeenCalledTimes(3);
    expect(sjUpdate).toHaveBeenCalledTimes(3);
    stop();
  });

  it("fires onSweep ONLY when at least one row was reaped", async () => {
    const { prisma } = combinedFakePrisma(0, 0);
    const onSweep = vi.fn();
    const stop = runReaperLoop(prisma, { intervalMs: 1000, onSweep });
    await vi.advanceTimersByTimeAsync(1500);
    expect(onSweep).not.toHaveBeenCalled();
    stop();
  });

  it("fires onSweep when reaper finds zombies", async () => {
    const { prisma } = combinedFakePrisma(2, 0);
    const onSweep = vi.fn();
    const stop = runReaperLoop(prisma, { intervalMs: 1000, onSweep });
    await vi.advanceTimersByTimeAsync(1500);
    expect(onSweep).toHaveBeenCalledWith({ confluenceReaped: 2, syncJobReaped: 0 });
    stop();
  });

  it("isolates errors per-tick so one DB failure doesn't kill the loop", async () => {
    const cfUpdate = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient pg error"))
      .mockResolvedValue({ count: 0 });
    const sjUpdate = vi.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      confluenceConnection: { updateMany: cfUpdate },
      syncJob: { updateMany: sjUpdate },
    } as unknown as PrismaClient;
    const onError = vi.fn();
    const stop = runReaperLoop(prisma, { intervalMs: 1000, onError });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onError).toHaveBeenCalledTimes(1);
    // Subsequent tick still ran — loop did not die.
    expect(cfUpdate).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stop() prevents further ticks", async () => {
    const { prisma, cfUpdate } = combinedFakePrisma(0, 0);
    const stop = runReaperLoop(prisma, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(cfUpdate).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(cfUpdate).toHaveBeenCalledTimes(1);
  });
});
