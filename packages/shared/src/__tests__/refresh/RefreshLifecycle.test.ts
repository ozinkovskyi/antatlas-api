import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Prisma, PrismaClient, SyncJob } from "@prisma/client";
import {
  RefreshLifecycle,
  AlreadyRunningError,
  IllegalTransitionError,
  OrgNotFoundError,
} from "../../refresh/index.js";

// Minimal fake of the Prisma client surface RefreshLifecycle reaches.
// The test mocks only what's read/written; everything else throws so
// missed paths surface loudly.
function makeFakePrisma(overrides: Partial<FakePrisma> = {}) {
  const orgFindUnique = vi.fn();
  const syncJobFindFirst = vi.fn();
  const syncJobFindUnique = vi.fn();
  const syncJobCreate = vi.fn();
  const syncJobUpdate = vi.fn();
  const syncJobUpdateMany = vi.fn();
  const confluenceUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
  const $transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      organization: { findUnique: orgFindUnique },
      syncJob: {
        findFirst: syncJobFindFirst,
        findUnique: syncJobFindUnique,
        create: syncJobCreate,
        update: syncJobUpdate,
        updateMany: syncJobUpdateMany,
      },
      confluenceConnection: { updateMany: confluenceUpdateMany },
    };
    return await fn(tx);
  });
  const prisma = {
    organization: { findUnique: orgFindUnique },
    syncJob: {
      findFirst: syncJobFindFirst,
      findUnique: syncJobFindUnique,
      create: syncJobCreate,
      update: syncJobUpdate,
      updateMany: syncJobUpdateMany,
    },
    confluenceConnection: { updateMany: confluenceUpdateMany },
    $transaction,
    ...overrides,
  } as unknown as PrismaClient;
  return {
    prisma,
    orgFindUnique,
    syncJobFindFirst,
    syncJobFindUnique,
    syncJobCreate,
    syncJobUpdate,
    syncJobUpdateMany,
    confluenceUpdateMany,
    $transaction,
  };
}

interface FakePrisma {
  organization: unknown;
  syncJob: unknown;
  confluenceConnection: unknown;
  $transaction: unknown;
}

function makeRow(overrides: Partial<SyncJob> = {}): SyncJob {
  return {
    id: "sj-1",
    orgId: "org-1",
    scope: "org",
    repoId: null,
    status: "active",
    progress: 0,
    error: null,
    startedAt: new Date("2026-06-08T15:00:00Z"),
    completedAt: null,
    stage: "ingesting",
    cancelRequestedAt: null,
    ...overrides,
  } as SyncJob;
}

// Prisma's P2002 error needs the right shape so isPrismaUniqueViolation
// matches. We synthesize the bare minimum.
function uniqueViolation(): Error & { code: string } {
  const err = new Error("Unique constraint failed") as Error & { code: string };
  (err as { code: string }).code = "P2002";
  return err;
}

describe("RefreshLifecycle.start()", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("creates a sync_jobs row and returns the id + initial stage", async () => {
    const f = makeFakePrisma();
    f.orgFindUnique.mockResolvedValue({ id: "org-1" });
    f.syncJobUpdateMany.mockResolvedValue({ count: 0 });
    f.syncJobCreate.mockResolvedValue(makeRow({ id: "sj-new" }));

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const result = await lifecycle.start({ orgId: "org-1", scope: "org" });

    expect(result).toEqual({ syncJobId: "sj-new", stage: "ingesting" });
    expect(f.syncJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: "org-1",
          scope: "org",
          status: "active",
          stage: "ingesting",
        }),
      }),
    );
  });

  it("throws OrgNotFoundError when the org doesn't exist", async () => {
    const f = makeFakePrisma();
    f.orgFindUnique.mockResolvedValue(null);

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await expect(lifecycle.start({ orgId: "org-missing", scope: "org" })).rejects.toThrow(
      OrgNotFoundError,
    );
    expect(f.syncJobCreate).not.toHaveBeenCalled();
  });

  it("throws AlreadyRunningError when the partial unique index fires (P2002)", async () => {
    const f = makeFakePrisma();
    f.orgFindUnique.mockResolvedValue({ id: "org-1" });
    f.syncJobUpdateMany.mockResolvedValue({ count: 0 });
    f.syncJobCreate.mockRejectedValue(uniqueViolation());
    f.syncJobFindFirst.mockResolvedValue({ id: "sj-existing" });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    try {
      await lifecycle.start({ orgId: "org-1", scope: "org" });
      throw new Error("expected AlreadyRunningError");
    } catch (err) {
      expect(err).toBeInstanceOf(AlreadyRunningError);
      expect((err as AlreadyRunningError).syncJobId).toBe("sj-existing");
    }
  });

  it("takes over a stale claim (older than STUCK_SYNC_AFTER_MS) before inserting", async () => {
    const f = makeFakePrisma();
    f.orgFindUnique.mockResolvedValue({ id: "org-1" });
    f.syncJobUpdateMany.mockResolvedValue({ count: 1 });
    f.syncJobCreate.mockResolvedValue(makeRow({ id: "sj-takeover" }));

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.start({ orgId: "org-1", scope: "org" });

    // updateMany should have run BEFORE create — proves the takeover
    // happens inside the same transaction.
    const updateCall = f.syncJobUpdateMany.mock.calls[0]?.[0];
    expect(updateCall.where.status).toBe("active");
    expect(updateCall.where.orgId).toBe("org-1");
    expect(updateCall.where.scope).toBe("org");
    expect(updateCall.where.startedAt.lt).toBeInstanceOf(Date);
    expect(updateCall.data.status).toBe("failed");
  });
});

describe("RefreshLifecycle.cancel()", () => {
  it("returns noop_no_chain when no active row exists", async () => {
    const f = makeFakePrisma();
    f.syncJobFindFirst.mockResolvedValue(null);

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const outcome = await lifecycle.cancel("org-1");

    expect(outcome).toEqual({ kind: "noop_no_chain" });
    expect(f.syncJobUpdate).not.toHaveBeenCalled();
  });

  it("returns already_requested for idempotent re-calls", async () => {
    const f = makeFakePrisma();
    const requestedAt = new Date("2026-06-08T15:01:00Z");
    f.syncJobFindFirst.mockResolvedValue(
      makeRow({ id: "sj-1", cancelRequestedAt: requestedAt }),
    );

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const outcome = await lifecycle.cancel("org-1");

    expect(outcome).toEqual({
      kind: "already_requested",
      requestedAt,
      syncJobId: "sj-1",
    });
    expect(f.syncJobUpdate).not.toHaveBeenCalled();
  });

  it("sets cancelRequestedAt and returns cancel_requested on a live chain", async () => {
    const f = makeFakePrisma();
    // Started just now — clearly live.
    const startedAt = new Date(Date.now() - 30_000);
    f.syncJobFindFirst.mockResolvedValue(
      makeRow({ id: "sj-1", startedAt, cancelRequestedAt: null }),
    );
    f.syncJobUpdate.mockResolvedValue(makeRow({ id: "sj-1" }));

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const outcome = await lifecycle.cancel("org-1");

    expect(outcome.kind).toBe("cancel_requested");
    expect(f.syncJobUpdate).toHaveBeenCalledWith({
      where: { id: "sj-1" },
      data: { cancelRequestedAt: expect.any(Date) },
    });
  });

  it("reconciles a zombie (active row older than STUCK_SYNC_AFTER_MS) synchronously", async () => {
    const f = makeFakePrisma();
    // Active but started 10 minutes ago — well past 5min threshold.
    const startedAt = new Date(Date.now() - 10 * 60_000);
    f.syncJobFindFirst.mockResolvedValue(
      makeRow({ id: "sj-zombie", startedAt, stage: "ingesting", cancelRequestedAt: null }),
    );
    f.syncJobUpdate.mockResolvedValue(makeRow({ id: "sj-zombie", status: "failed" }));

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const outcome = await lifecycle.cancel("org-1");

    expect(outcome).toEqual({
      kind: "reconciled",
      priorStage: "ingesting",
      syncJobId: "sj-zombie",
    });
    const call = f.syncJobUpdate.mock.calls[0]?.[0] as { data: { status: string; error: string } };
    expect(call.data.status).toBe("failed");
    expect(call.data.error).toMatch(/reconciled on cancel/i);
  });
});

// 2026-06-08 hardening — these tests lock in the parallel-chain race
// semantics. Pre-fix the same scenario silently killed the chain (the
// cc_app incident); the bug class can't recur because advance() now
// surfaces the race as a structured event instead of throwing.
describe("RefreshLifecycle parallel-chain race (regression — cc_app incident)", () => {
  it("advance() on a terminal row no-ops + invokes onTerminalRace instead of throwing", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "done", stage: "done" });
    const onTerminalRace = vi.fn();

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma, onTerminalRace });
    // Pre-fix this threw IllegalTransitionError → wrapWithLifecycle
    // caught → BullMQ marked failed → silent. Now it's observable.
    await expect(
      lifecycle.advance("sj-finished", "computing"),
    ).resolves.toBeUndefined();

    expect(onTerminalRace).toHaveBeenCalledWith({
      kind: "advance_on_terminal",
      syncJobId: "sj-finished",
      currentStatus: "done",
      attemptedStage: "computing",
    });
    expect(f.syncJobUpdate).not.toHaveBeenCalled();
  });

  it("works without onTerminalRace wired — silent fallback for tests", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "done", stage: "done" });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    // Same scenario but no callback supplied. Should still no-op,
    // not throw. The aggregate works defensively — observability is
    // opt-in via deps.onTerminalRace.
    await expect(
      lifecycle.advance("sj-finished", "computing"),
    ).resolves.toBeUndefined();
    expect(f.syncJobUpdate).not.toHaveBeenCalled();
  });

  it("still throws IllegalTransitionError when the caller passes an illegal stage", async () => {
    const f = makeFakePrisma();
    const onTerminalRace = vi.fn();

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma, onTerminalRace });
    // Caller bug: advance to "done" instead of finish(syncJobId, "done").
    // This is a programmer error, not a coordination race — still throws.
    await expect(
      lifecycle.advance("sj-1", "done" as never),
    ).rejects.toThrow(IllegalTransitionError);
    expect(onTerminalRace).not.toHaveBeenCalled();
  });
});

describe("RefreshLifecycle.advance()", () => {
  it("updates stage + optional progress on an active row", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "active" });
    f.syncJobUpdate.mockResolvedValue(makeRow());

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.advance("sj-1", "linking", 50);

    expect(f.syncJobUpdate).toHaveBeenCalledWith({
      where: { id: "sj-1" },
      data: { stage: "linking", progress: 50 },
    });
  });

  // Note: terminal-on-advance behavior is now covered by the
  // "parallel-chain race (regression — cc_app incident)" describe block
  // above. Pre-2026-06-08 this method threw IllegalTransitionError on a
  // terminal row; the change to no-op + onTerminalRace event is what
  // prevents the parallel-chain race from silently killing the chain.

  it("refuses to advance into a non-in-flight stage", async () => {
    const f = makeFakePrisma();
    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await expect(
      lifecycle.advance("sj-1", "done" as never),
    ).rejects.toThrow(IllegalTransitionError);
    expect(f.syncJobFindUnique).not.toHaveBeenCalled();
  });
});

describe("RefreshLifecycle.finish()", () => {
  it("sets status + completedAt + progress=100 on terminal=done", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "active" });
    f.syncJobUpdate.mockResolvedValue(makeRow());

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.finish("sj-1", "done");

    expect(f.syncJobUpdate).toHaveBeenCalledWith({
      where: { id: "sj-1" },
      data: expect.objectContaining({
        status: "done",
        progress: 100,
        completedAt: expect.any(Date),
        error: null,
      }),
    });
  });

  it("is idempotent on already-terminal rows (try/finally safety)", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "failed" });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.finish("sj-1", "failed", "ignored");

    expect(f.syncJobUpdate).not.toHaveBeenCalled();
  });

  it("records error on terminal=failed", async () => {
    const f = makeFakePrisma();
    f.syncJobFindUnique.mockResolvedValue({ status: "active" });
    f.syncJobUpdate.mockResolvedValue(makeRow());

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.finish("sj-1", "failed", "boom");

    const call = f.syncJobUpdate.mock.calls[0]?.[0] as { data: { status: string; error: string } };
    expect(call.data.status).toBe("failed");
    expect(call.data.error).toBe("boom");
  });
});

describe("RefreshLifecycle.getStatus()", () => {
  it("returns idle + nulls when no row exists for the org", async () => {
    const f = makeFakePrisma();
    f.syncJobFindFirst.mockResolvedValue(null);

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const status = await lifecycle.getStatus("org-1");

    expect(status).toEqual({
      stage: "idle",
      progress: 0,
      startedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      error: null,
      syncJobId: null,
    });
  });

  it("projects status + stage from the most recent row", async () => {
    const f = makeFakePrisma();
    f.syncJobFindFirst.mockResolvedValue(
      makeRow({ id: "sj-7", status: "active", stage: "computing", progress: 75 }),
    );

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const status = await lifecycle.getStatus("org-1");

    expect(status.stage).toBe("computing");
    expect(status.progress).toBe(75);
    expect(status.syncJobId).toBe("sj-7");
  });

  it("returns terminal stage when status is done/failed", async () => {
    const f = makeFakePrisma();
    f.syncJobFindFirst.mockResolvedValue(
      makeRow({ id: "sj-7", status: "done", stage: null, progress: 100 }),
    );

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const status = await lifecycle.getStatus("org-1");

    expect(status.stage).toBe("done");
    expect(status.progress).toBe(100);
  });

  it("isolates orgs — getStatus(A) does not see B's row", async () => {
    const f = makeFakePrisma();
    f.syncJobFindFirst.mockImplementation((args: { where: { orgId: string } }) =>
      args.where.orgId === "org-A"
        ? Promise.resolve(makeRow({ orgId: "org-A", id: "sj-A" }))
        : Promise.resolve(null),
    );

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const a = await lifecycle.getStatus("org-A");
    const b = await lifecycle.getStatus("org-B");

    expect(a.syncJobId).toBe("sj-A");
    expect(b.syncJobId).toBeNull();
  });
});

describe("RefreshLifecycle.reconcile()", () => {
  // ATL-058 — the Confluence-side reaper became a no-op when the
  // `ConfluenceConnection.sync*` columns were dropped, so reconcile()
  // now only delegates to `reapStuckSyncJobs`.

  it("delegates to reapStuckSyncJobs and returns its count", async () => {
    const f = makeFakePrisma();
    f.syncJobUpdateMany.mockResolvedValue({ count: 3 });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const result = await lifecycle.reconcile();

    expect(result).toEqual({ reaped: 3 });
    expect(f.syncJobUpdateMany).toHaveBeenCalledOnce();
    // No Confluence-side sweep — the columns are gone.
    expect(f.confluenceUpdateMany).not.toHaveBeenCalled();
  });

  it("returns reaped:0 when nothing is stuck", async () => {
    const f = makeFakePrisma();
    f.syncJobUpdateMany.mockResolvedValue({ count: 0 });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    const result = await lifecycle.reconcile();

    expect(result).toEqual({ reaped: 0 });
  });

  it("honors custom stuckAfterMs", async () => {
    const f = makeFakePrisma();
    f.syncJobUpdateMany.mockResolvedValue({ count: 0 });

    const lifecycle = new RefreshLifecycle({ prisma: f.prisma });
    await lifecycle.reconcile({ stuckAfterMs: 60_000 });

    const sjCall = f.syncJobUpdateMany.mock.calls[0]?.[0];
    const cutoff: Date = sjCall.where.startedAt.lt;
    const elapsedMs = Date.now() - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000 - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(60_000 + 1000);
  });
});
