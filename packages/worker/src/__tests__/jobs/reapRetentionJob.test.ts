import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findMany: vi.fn() },
  organizationSettings: { findUnique: vi.fn() },
  repoChangeEvent: { deleteMany: vi.fn(), count: vi.fn() },
  trailEvent: { deleteMany: vi.fn(), count: vi.fn() },
  sourceFetchAudit: { deleteMany: vi.fn(), count: vi.fn() },
  matchDecisionLog: { deleteMany: vi.fn(), count: vi.fn() },
  // B7 — OrgAuditEvent retention; reapRetention deletes here too.
  orgAuditEvent: {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    count: vi.fn().mockResolvedValue(0),
  },
  // P3.B.4 — defense-in-depth stuck-sync reapers run before the per-org sweep.
  confluenceConnection: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  syncJob: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  // P3.B.7 — per-org sweep history persistence.
  retentionSweepRun: { create: vi.fn().mockResolvedValue({ id: "run-1" }) },
}));

// P3.C.3 — mutable config mock so each test can drive RETENTION_DRY_RUN /
// OPS_SLACK_WEBHOOK_URL without re-importing the job module.
const mockConfig = vi.hoisted(() => ({
  RETENTION_DRY_RUN: false,
  OPS_SLACK_WEBHOOK_URL: undefined as string | undefined,
}));

const mockSendRetentionSweepSummary = vi.hoisted(() => vi.fn());

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

vi.mock("../../config.js", () => ({ config: mockConfig }));

vi.mock("../../integrations/slack.client.js", () => ({
  sendRetentionSweepSummary: mockSendRetentionSweepSummary,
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
    mockPrisma.repoChangeEvent.count.mockResolvedValue(0);
    mockPrisma.trailEvent.count.mockResolvedValue(0);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(0);
    mockPrisma.matchDecisionLog.count.mockResolvedValue(0);
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.syncJob.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.retentionSweepRun.create.mockResolvedValue({ id: "run-1" });
    mockConfig.RETENTION_DRY_RUN = false;
    mockConfig.OPS_SLACK_WEBHOOK_URL = undefined;
    mockSendRetentionSweepSummary.mockReset().mockResolvedValue(undefined);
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
      orgAuditEvent: 0,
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
      orgAuditEvent: 0,
    });
    expect(mockPrisma.repoChangeEvent.deleteMany).not.toHaveBeenCalled();
  });

  it("P3.B.4 / ATL-058 — runs the SyncJob stuck-sync reaper BEFORE the per-org retention loop and reports counts", async () => {
    // ATL-058 — the Confluence-side reaper became a no-op when the
    // `ConfluenceConnection.sync*` columns were dropped. Only the
    // SyncJob-side sweep runs now; the return shape preserves
    // `stuckSyncsReaped: 0` for callers/dashboards keyed on it.
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.syncJob.updateMany.mockResolvedValue({ count: 4 });

    const result = await processReapRetention(makeJob());

    expect(result.stuckSyncsReaped).toBe(0);
    expect(result.stuckSyncJobsReaped).toBe(4);

    // Order assertion: the SyncJob reaper must run before the org loop's
    // first delete.
    const sjOrder = mockPrisma.syncJob.updateMany.mock.invocationCallOrder[0]!;
    const repoDelOrder = mockPrisma.repoChangeEvent.deleteMany.mock.invocationCallOrder[0]!;
    expect(sjOrder).toBeLessThan(repoDelOrder);
  });

  it("P3.B.4 — a stuck-sync reaper failure does NOT block the per-org retention sweep", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    // ATL-058 — fail the only remaining reaper (SyncJob-side) to prove
    // the per-org sweep is isolated from a reaper crash.
    mockPrisma.syncJob.updateMany.mockRejectedValue(new Error("DB down"));
    mockPrisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 11 });

    const result = await processReapRetention(makeJob());

    // The stuck-sync reaper errored → count reported as 0; per-org sweep
    // still runs.
    expect(result.stuckSyncsReaped).toBe(0);
    expect(result.stuckSyncJobsReaped).toBe(0);
    expect(result.totalDeleted.repoChangeEvent).toBe(11);
  });

  // ─── P3.B.7 — RetentionSweepRun persistence ─────────────────────────────

  it("P3.B.7 — writes one RetentionSweepRun row per org with delete counts and durationMs", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }, { id: "org-2" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.deleteMany
      .mockResolvedValueOnce({ count: 5 })
      .mockResolvedValueOnce({ count: 3 });
    mockPrisma.trailEvent.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.sourceFetchAudit.deleteMany.mockResolvedValue({ count: 7 });

    await processReapRetention(makeJob());

    expect(mockPrisma.retentionSweepRun.create).toHaveBeenCalledTimes(2);
    const calls = mockPrisma.retentionSweepRun.create.mock.calls.map((c) => c[0].data);
    expect(calls[0]!.orgId).toBe("org-1");
    expect(calls[0]!.repoChangeEventDeleted).toBe(5);
    expect(calls[0]!.trailEventDeleted).toBe(1);
    expect(calls[0]!.sourceFetchAuditDeleted).toBe(7);
    expect(calls[0]!.matchDecisionLogDeleted).toBe(0);
    expect(calls[0]!.errorMessage).toBeUndefined();
    expect(calls[0]!.startedAt).toBeInstanceOf(Date);
    expect(calls[0]!.finishedAt).toBeInstanceOf(Date);
    expect(typeof calls[0]!.durationMs).toBe("number");
    expect(calls[0]!.durationMs).toBeGreaterThanOrEqual(0);

    expect(calls[1]!.orgId).toBe("org-2");
    expect(calls[1]!.repoChangeEventDeleted).toBe(3);
  });

  it("P3.B.7 — writes a row with errorMessage when the per-org reap throws", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-bad" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.deleteMany.mockRejectedValue(new Error("Postgres timeout"));

    await processReapRetention(makeJob());

    expect(mockPrisma.retentionSweepRun.create).toHaveBeenCalledTimes(1);
    const data = mockPrisma.retentionSweepRun.create.mock.calls[0]![0].data;
    expect(data.orgId).toBe("org-bad");
    expect(data.errorMessage).toBe("Postgres timeout");
    expect(data.repoChangeEventDeleted).toBeUndefined();   // schema default applies
  });

  it("P3.B.7 — persistence failure does not corrupt the sweep result (totals still aggregated, return shape unchanged)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 9 });
    // Persistence throws — but the deletes already happened.
    mockPrisma.retentionSweepRun.create.mockRejectedValue(new Error("create failed"));

    const result = await processReapRetention(makeJob());

    expect(result.totalDeleted.repoChangeEvent).toBe(9);
    expect(result.orgsSwept).toBe(1);
  });

  // ─── P3.C.3 — dry-run mode for the production rollout window ────────────

  it("P3.C.3 — dry-run swaps deleteMany for count() (no destructive writes) and reports counts", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.count.mockResolvedValue(12);
    mockPrisma.trailEvent.count.mockResolvedValue(3);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(8);

    const result = await processReapRetention(makeJob());

    expect(mockPrisma.repoChangeEvent.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.trailEvent.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.sourceFetchAudit.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.matchDecisionLog.deleteMany).not.toHaveBeenCalled();

    expect(mockPrisma.repoChangeEvent.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.trailEvent.count).toHaveBeenCalledTimes(1);
    expect(mockPrisma.sourceFetchAudit.count).toHaveBeenCalledTimes(1);

    // Counts surface in the same return shape — operators read the would-be
    // deletes via the same field names they'll see in the real sweep.
    expect(result.totalDeleted).toEqual({
      repoChangeEvent: 12,
      trailEvent: 3,
      sourceFetchAudit: 8,
      matchDecisionLog: 0,
      orgAuditEvent: 0,
    });
  });

  it("P3.C.3 — dry-run does NOT persist a RetentionSweepRun row (audit trail stays free of dry-run noise)", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }, { id: "org-2" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.count.mockResolvedValue(5);

    await processReapRetention(makeJob());

    expect(mockPrisma.retentionSweepRun.create).not.toHaveBeenCalled();
  });

  it("P3.C.3 — dry-run on a per-org count() failure: error logged, RetentionSweepRun still NOT persisted, sweep continues to next org", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-bad" }, { id: "org-good" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.count
      .mockRejectedValueOnce(new Error("count timeout"))
      .mockResolvedValueOnce(7);

    const result = await processReapRetention(makeJob());

    expect(result.orgsSwept).toBe(2);
    expect(result.totalDeleted.repoChangeEvent).toBe(7);
    // Mirror the success path: dry-run leaves no audit-trail rows even on
    // per-org failure, so the operator's view of past sweeps stays clean.
    expect(mockPrisma.retentionSweepRun.create).not.toHaveBeenCalled();
  });

  it("P3.C.3 — dry-run posts a Slack summary per org when OPS_SLACK_WEBHOOK_URL is set (even with zero counts)", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockConfig.OPS_SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/X";
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }, { id: "org-2" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    // org-1 has matches; org-2 has none. Both should still post in dry-run mode
    // so the operator sees every sweep landing in the channel.
    mockPrisma.repoChangeEvent.count.mockResolvedValueOnce(4).mockResolvedValueOnce(0);

    await processReapRetention(makeJob());

    expect(mockSendRetentionSweepSummary).toHaveBeenCalledTimes(2);
    const [webhookUrl, payload] = mockSendRetentionSweepSummary.mock.calls[0]!;
    expect(webhookUrl).toBe("https://hooks.slack.com/services/T/B/X");
    expect(payload).toMatchObject({
      orgId: "org-1",
      dryRun: true,
      counts: { repoChangeEvent: 4 },
    });
    expect(typeof payload.durationMs).toBe("number");
  });

  it("P3.C.3 — real sweep with zero deletes does NOT post Slack (avoid daily empty-channel noise)", async () => {
    mockConfig.RETENTION_DRY_RUN = false;
    mockConfig.OPS_SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/X";
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    // every deleteMany returns 0 (default in beforeEach).

    await processReapRetention(makeJob());

    expect(mockSendRetentionSweepSummary).not.toHaveBeenCalled();
  });

  it("P3.C.3 — real sweep with non-zero deletes DOES post Slack when OPS webhook is configured", async () => {
    mockConfig.RETENTION_DRY_RUN = false;
    mockConfig.OPS_SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/X";
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.deleteMany.mockResolvedValue({ count: 9 });

    await processReapRetention(makeJob());

    expect(mockSendRetentionSweepSummary).toHaveBeenCalledTimes(1);
    expect(mockSendRetentionSweepSummary.mock.calls[0]![1]).toMatchObject({
      orgId: "org-1",
      dryRun: false,
      counts: { repoChangeEvent: 9 },
    });
  });

  it("P3.C.3 — Slack post failure does NOT fail the sweep (totals still returned)", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockConfig.OPS_SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/X";
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.count.mockResolvedValue(5);
    mockSendRetentionSweepSummary.mockRejectedValue(new Error("slack 500"));

    const result = await processReapRetention(makeJob());

    expect(result.totalDeleted.repoChangeEvent).toBe(5);
    expect(result.orgsSwept).toBe(1);
  });

  it("P3.C.3 — no OPS webhook configured: no Slack call attempted (even in dry-run mode)", async () => {
    mockConfig.RETENTION_DRY_RUN = true;
    mockConfig.OPS_SLACK_WEBHOOK_URL = undefined;
    mockPrisma.organization.findMany.mockResolvedValue([{ id: "org-1" }]);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.count.mockResolvedValue(3);

    await processReapRetention(makeJob());

    expect(mockSendRetentionSweepSummary).not.toHaveBeenCalled();
  });
});
