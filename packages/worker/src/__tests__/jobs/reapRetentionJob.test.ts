import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findMany: vi.fn() },
  organizationSettings: { findUnique: vi.fn() },
  repoChangeEvent: { deleteMany: vi.fn() },
  trailEvent: { deleteMany: vi.fn() },
  sourceFetchAudit: { deleteMany: vi.fn() },
  matchDecisionLog: { deleteMany: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

import { processReapRetention } from "../../jobs/reapRetentionJob.js";
import type { Job } from "bullmq";

const makeJob = () => ({ id: "job-1", data: {} }) as unknown as Job;

describe("reapRetentionJob (P2.7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.trailEvent.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.sourceFetchAudit.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.matchDecisionLog.deleteMany.mockResolvedValue({ count: 0 });
  });

  it("loops every org, scopes deletes by orgId, and aggregates per-table counts", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { id: "org-1" },
      { id: "org-2" },
    ]);
    mockPrisma.organizationSettings.findUnique.mockImplementation(async ({ where }) => {
      if (where.orgId === "org-1") return null;            // defaults
      return { orgId: "org-2", retainMatchDecisionLogDays: 365 };
    });
    mockPrisma.repoChangeEvent.deleteMany.mockResolvedValueOnce({ count: 5 }).mockResolvedValueOnce({ count: 3 });
    mockPrisma.trailEvent.deleteMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 1 });
    mockPrisma.sourceFetchAudit.deleteMany.mockResolvedValueOnce({ count: 10 }).mockResolvedValueOnce({ count: 7 });
    mockPrisma.matchDecisionLog.deleteMany.mockResolvedValue({ count: 4 });

    const result = await processReapRetention(makeJob());

    expect(result.orgsSwept).toBe(2);
    expect(result.totalDeleted).toEqual({
      repoChangeEvent: 8,
      trailEvent: 3,
      sourceFetchAudit: 17,
      // org-1 has indefinite default → no MatchDecisionLog deletes; org-2 has finite → 4
      matchDecisionLog: 4,
    });

    // Cross-org leak guard: every delete carried an orgId scope; verify by
    // checking the where clause for each call has a string orgId.
    for (const fn of [
      mockPrisma.repoChangeEvent.deleteMany,
      mockPrisma.trailEvent.deleteMany,
      mockPrisma.sourceFetchAudit.deleteMany,
    ]) {
      for (const call of fn.mock.calls) {
        expect(typeof call[0].where.orgId).toBe("string");
      }
    }

    // org-1 (default settings, MatchDecisionLog indefinite) → no log delete.
    // org-2 (override 365d) → exactly one log delete scoped to org-2.
    expect(mockPrisma.matchDecisionLog.deleteMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.matchDecisionLog.deleteMany.mock.calls[0]![0].where.orgId).toBe("org-2");
  });

  it("a per-org failure does not stop the sweep — remaining orgs still processed", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { id: "org-bad" },
      { id: "org-good" },
    ]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);

    // org-bad's first delete throws; org-good still runs.
    mockPrisma.repoChangeEvent.deleteMany
      .mockRejectedValueOnce(new Error("Postgres timeout"))
      .mockResolvedValueOnce({ count: 7 });
    mockPrisma.trailEvent.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.sourceFetchAudit.deleteMany.mockResolvedValue({ count: 0 });

    const result = await processReapRetention(makeJob());

    expect(result.orgsSwept).toBe(2);
    // Both orgs were attempted (org-bad + org-good); only org-good's deletes succeeded.
    expect(mockPrisma.repoChangeEvent.deleteMany).toHaveBeenCalledTimes(2);
    expect(result.totalDeleted.repoChangeEvent).toBe(7);
  });

  it("reports zero counts when no orgs exist", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([]);

    const result = await processReapRetention(makeJob());

    expect(result.orgsSwept).toBe(0);
    expect(result.totalDeleted).toEqual({
      repoChangeEvent: 0,
      trailEvent: 0,
      sourceFetchAudit: 0,
      matchDecisionLog: 0,
    });
    expect(mockPrisma.repoChangeEvent.deleteMany).not.toHaveBeenCalled();
  });
});
