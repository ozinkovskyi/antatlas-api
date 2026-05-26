import { describe, expect, it, vi } from "vitest";
import { reapRetention, type ReaperPrisma } from "../sync/reapRetention.js";

function fakePrisma() {
  return {
    repoChangeEvent: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    trailEvent: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    sourceFetchAudit: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    matchDecisionLog: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    orgAuditEvent: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
  } as unknown as ReaperPrisma & {
    repoChangeEvent: { deleteMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
    trailEvent: { deleteMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
    sourceFetchAudit: { deleteMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
    matchDecisionLog: { deleteMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
    orgAuditEvent: { deleteMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
  };
}

const NOW = new Date("2026-05-02T00:00:00Z");
const ORG = "org-1";

describe("reapRetention — defaults", () => {
  it("defaults: deletes RepoChangeEvent older than 365d, TrailEvent older than 365d, SourceFetchAudit older than 90d, MatchDecisionLog NEVER", async () => {
    const prisma = fakePrisma();
    await reapRetention(prisma, ORG, null, NOW);

    const repoCall = prisma.repoChangeEvent.deleteMany.mock.calls[0]![0];
    expect(repoCall.where.orgId).toBe(ORG);
    expect(repoCall.where.authoredAt.lt).toEqual(new Date("2025-05-02T00:00:00Z"));

    const trailCall = prisma.trailEvent.deleteMany.mock.calls[0]![0];
    expect(trailCall.where.prMergedAt.lt).toEqual(new Date("2025-05-02T00:00:00Z"));

    const auditCall = prisma.sourceFetchAudit.deleteMany.mock.calls[0]![0];
    expect(auditCall.where.fetchedAt.lt).toEqual(new Date("2026-02-01T00:00:00Z"));

    // MatchDecisionLog: NOT touched at all when TTL is null (indefinite default)
    expect(prisma.matchDecisionLog.deleteMany).not.toHaveBeenCalled();
  });

  it("returns zero counts when nothing was deleted", async () => {
    const prisma = fakePrisma();
    const result = await reapRetention(prisma, ORG, null, NOW);
    expect(result).toEqual({
      repoChangeEventDeleted: 0,
      trailEventDeleted: 0,
      sourceFetchAuditDeleted: 0,
      matchDecisionLogDeleted: 0,
      orgAuditEventDeleted: 0,
    });
  });
});

describe("reapRetention — overrides", () => {
  it("respects per-org retainRepoChangeEventDays override", async () => {
    const prisma = fakePrisma();
    await reapRetention(prisma, ORG, { retainRepoChangeEventDays: 30 }, NOW);
    const cutoff = prisma.repoChangeEvent.deleteMany.mock.calls[0]![0].where.authoredAt.lt;
    expect(cutoff).toEqual(new Date("2026-04-02T00:00:00Z"));
  });

  it("respects per-org retainSourceFetchAuditDays override", async () => {
    const prisma = fakePrisma();
    await reapRetention(prisma, ORG, { retainSourceFetchAuditDays: 7 }, NOW);
    const cutoff = prisma.sourceFetchAudit.deleteMany.mock.calls[0]![0].where.fetchedAt.lt;
    expect(cutoff).toEqual(new Date("2026-04-25T00:00:00Z"));
  });

  it("only deletes MatchDecisionLog when the org explicitly sets a finite TTL", async () => {
    const prisma = fakePrisma();
    await reapRetention(prisma, ORG, { retainMatchDecisionLogDays: 365 }, NOW);
    expect(prisma.matchDecisionLog.deleteMany).toHaveBeenCalledTimes(1);
    const cutoff = prisma.matchDecisionLog.deleteMany.mock.calls[0]![0].where.decidedAt.lt;
    expect(cutoff).toEqual(new Date("2025-05-02T00:00:00Z"));
  });

  it("ignores non-positive override values and falls back to defaults", async () => {
    const prisma = fakePrisma();
    await reapRetention(
      prisma,
      ORG,
      {
        retainRepoChangeEventDays: 0,
        retainTrailEventDays: -5,
        retainSourceFetchAuditDays: 1.5,
      },
      NOW,
    );
    const repoCutoff = prisma.repoChangeEvent.deleteMany.mock.calls[0]![0].where.authoredAt.lt;
    expect(repoCutoff).toEqual(new Date("2025-05-02T00:00:00Z"));
    const trailCutoff = prisma.trailEvent.deleteMany.mock.calls[0]![0].where.prMergedAt.lt;
    expect(trailCutoff).toEqual(new Date("2025-05-02T00:00:00Z"));
    const auditCutoff = prisma.sourceFetchAudit.deleteMany.mock.calls[0]![0].where.fetchedAt.lt;
    expect(auditCutoff).toEqual(new Date("2026-02-01T00:00:00Z"));
  });

  it("orgId scope is required on every delete (cross-org leak guard)", async () => {
    const prisma = fakePrisma();
    await reapRetention(prisma, ORG, { retainMatchDecisionLogDays: 365 }, NOW);
    for (const call of prisma.repoChangeEvent.deleteMany.mock.calls) {
      expect(call[0].where.orgId).toBe(ORG);
    }
    for (const call of prisma.trailEvent.deleteMany.mock.calls) {
      expect(call[0].where.orgId).toBe(ORG);
    }
    for (const call of prisma.sourceFetchAudit.deleteMany.mock.calls) {
      expect(call[0].where.orgId).toBe(ORG);
    }
    for (const call of prisma.matchDecisionLog.deleteMany.mock.calls) {
      expect(call[0].where.orgId).toBe(ORG);
    }
  });

  it("returns the per-table delete counts surfaced by Prisma", async () => {
    const prisma = fakePrisma();
    prisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 12 });
    prisma.trailEvent.deleteMany.mockResolvedValue({ count: 3 });
    prisma.sourceFetchAudit.deleteMany.mockResolvedValue({ count: 99 });
    prisma.matchDecisionLog.deleteMany.mockResolvedValue({ count: 1 });

    const result = await reapRetention(prisma, ORG, { retainMatchDecisionLogDays: 30 }, NOW);
    expect(result).toEqual({
      repoChangeEventDeleted: 12,
      trailEventDeleted: 3,
      sourceFetchAuditDeleted: 99,
      matchDecisionLogDeleted: 1,
      orgAuditEventDeleted: 0,
    });
  });
});

describe("reapRetention — P3.C.3 dry-run", () => {
  it("dryRun=true uses count() instead of deleteMany() with the same WHERE clauses", async () => {
    const prisma = fakePrisma();
    prisma.repoChangeEvent.count.mockResolvedValue(7);
    prisma.trailEvent.count.mockResolvedValue(2);
    prisma.sourceFetchAudit.count.mockResolvedValue(11);

    const result = await reapRetention(prisma, ORG, null, NOW, { dryRun: true });

    expect(prisma.repoChangeEvent.deleteMany).not.toHaveBeenCalled();
    expect(prisma.trailEvent.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sourceFetchAudit.deleteMany).not.toHaveBeenCalled();
    expect(prisma.matchDecisionLog.deleteMany).not.toHaveBeenCalled();

    // Same WHERE shape — operators rely on this so the dry-run accurately
    // simulates the real sweep's reach.
    const repoCall = prisma.repoChangeEvent.count.mock.calls[0]![0];
    expect(repoCall.where.orgId).toBe(ORG);
    expect(repoCall.where.authoredAt.lt).toEqual(new Date("2025-05-02T00:00:00Z"));

    expect(result).toEqual({
      repoChangeEventDeleted: 7,
      trailEventDeleted: 2,
      sourceFetchAuditDeleted: 11,
      matchDecisionLogDeleted: 0,
      orgAuditEventDeleted: 0,
    });
  });

  it("dryRun=true with finite MatchDecisionLog TTL: counts the log table too", async () => {
    const prisma = fakePrisma();
    prisma.matchDecisionLog.count.mockResolvedValue(4);

    const result = await reapRetention(
      prisma,
      ORG,
      { retainMatchDecisionLogDays: 365 },
      NOW,
      { dryRun: true },
    );

    expect(prisma.matchDecisionLog.count).toHaveBeenCalledTimes(1);
    expect(prisma.matchDecisionLog.deleteMany).not.toHaveBeenCalled();
    expect(result.matchDecisionLogDeleted).toBe(4);
  });

  it("dryRun defaults to false (omitted options behave as a real sweep)", async () => {
    const prisma = fakePrisma();
    prisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 5 });

    const result = await reapRetention(prisma, ORG, null, NOW);

    expect(prisma.repoChangeEvent.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.repoChangeEvent.count).not.toHaveBeenCalled();
    expect(result.repoChangeEventDeleted).toBe(5);
  });
});
