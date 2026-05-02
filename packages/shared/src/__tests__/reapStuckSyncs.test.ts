import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  reapStuckSyncs,
  reapStuckSyncJobs,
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

  it("marks reaped rows as done with an explanatory error and a finish timestamp", async () => {
    const { prisma, updateMany } = fakePrisma({ count: 3 });
    await reapStuckSyncs(prisma);
    const call = updateMany.mock.calls[0]![0];
    expect(call.data.syncStage).toBe("done");
    expect(call.data.syncError).toMatch(/abandoned/i);
    expect(call.data.syncFinishedAt).toBeInstanceOf(Date);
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
