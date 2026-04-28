import { describe, it, expect, vi, beforeEach } from "vitest";
import { reapStuckSyncs, STUCK_SYNC_AFTER_MS } from "../sync/reapStuckSyncs.js";
import type { PrismaClient } from "@prisma/client";

function fakePrisma(updateManyResult: { count: number }) {
  const updateMany = vi.fn().mockResolvedValue(updateManyResult);
  const prisma = {
    confluenceConnection: { updateMany },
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
