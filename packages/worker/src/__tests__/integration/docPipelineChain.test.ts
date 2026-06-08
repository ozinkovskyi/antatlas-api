// B5.11 — Full-chain integration test for the doc pipeline.
//
// Drives ingestConfluence → linkDocsToCode → computeFreshness synchronously
// against a real Postgres, mocking only the external clients (Confluence,
// Claude, BullMQ Queue). Asserts the contract each job hands off to the next,
// so a future refactor that breaks shape compatibility fails here before
// reaching production.
//
// Skipped automatically when DATABASE_URL points at the unit-test stub set
// by setup.ts — the test only runs when the parent process has wired in a
// real Postgres connection (CI, .env file, or exported env var).

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  listSpaces: vi.fn(),
  listPages: vi.fn(),
  getPageContent: vi.fn(),
}));

vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: vi.fn().mockResolvedValue(JSON.stringify({ links: [] })),
  LINKING_SYSTEM_PROMPT: "link",
  SUMMARY_SYSTEM_PROMPT: "summary",
  modelForRole: vi.fn(() => "test-model"),
  makeRoleCaller: vi.fn(() => vi.fn().mockResolvedValue("")),
}));

vi.mock("bullmq", async () => {
  const actual = await vi.importActual<typeof import("bullmq")>("bullmq");
  return {
    ...actual,
    Queue: vi.fn().mockImplementation(() => ({
      add: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    })),
  };
});

import { PrismaClient } from "@prisma/client";
import type { Job } from "bullmq";
import {
  getValidToken,
  listSpaces,
  listPages,
  getPageContent,
} from "../../integrations/confluence.client.js";
import { process as processIngest } from "../../jobs/ingestConfluence.js";
import { process as processLink } from "../../jobs/linkDocsToCode.js";
import { process as processCompute } from "../../jobs/computeFreshness.js";
import type {
  IngestConfluencePayload,
  LinkDocsToCodePayload,
  ComputeFreshnessPayload,
} from "@antatlas/shared";
import { seedOrgWithConfluence, teardownOrg, RUN_ID } from "../helpers/integrationDb.js";

const FAKE_DB_URL = "postgresql://test:test@localhost:5432/test";
const SKIP = !process.env.DATABASE_URL || process.env.DATABASE_URL === FAKE_DB_URL;

function makeJob<T>(data: T): Job<T> {
  return { data, updateProgress: vi.fn().mockResolvedValue(undefined) } as unknown as Job<T>;
}

describe.skipIf(SKIP)("doc pipeline chain — ingest → link → compute (B5.11)", () => {
  const prisma = new PrismaClient();

  let orgId: string;
  let repoId: string;

  beforeAll(async () => {
    const seeded = await seedOrgWithConfluence(prisma, { tag: "chain" });
    orgId = seeded.orgId;
    repoId = seeded.repoId;

    // Confluence client mocks: a single space with a single page that
    // mentions the repo's GitHub URL — a strong deterministic signal that
    // the engine will resolve to status='auto_linked'.
    const fullName = (await prisma.repository.findUniqueOrThrow({ where: { id: repoId } })).fullName;
    const ghUrl = `https://github.com/${fullName}`;

    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "stub-token",
      cloudId: `cloud-${RUN_ID}`,
      siteUrl: `https://${RUN_ID}.atlassian.net`,
    });
    (listSpaces as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: `sp-${RUN_ID}`, key: "ENG", name: "Engineering", type: "global", status: "current", _links: { webui: "/spaces/ENG" } },
    ]);
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: `pg-${RUN_ID}`,
        title: "Payments API guide",
        status: "current",
        version: { number: 1, createdAt: "2026-01-01T00:00:00.000Z" },
        _links: { webui: "/pages/123" },
      },
    ]);
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      `See ${ghUrl} for the implementation. The Payments API is documented here.`,
    );
  });

  afterAll(async () => {
    if (orgId) await teardownOrg(prisma, orgId);
    await prisma.$disconnect();
  });

  it("happy path: walks ingest → link → compute and writes the expected rows at each hop", async () => {
    // ATL-058: the chain now hangs off a sync_jobs row owned by
    // RefreshLifecycle. The API-side /freshness/refresh route creates
    // this row; here we simulate that by creating one directly and
    // threading its id through each stage via syncJobId/parentSyncJobId.
    const syncJobRow = await prisma.syncJob.create({
      data: {
        orgId,
        scope: "org",
        status: "active",
        progress: 0,
        stage: "ingesting",
      },
    });
    const syncJobId = syncJobRow.id;

    // ── Stage 1: ingest ────────────────────────────────────────────────
    await processIngest(makeJob<IngestConfluencePayload>({ orgId, syncJobId }));

    const afterIngest = await prisma.syncJob.findUniqueOrThrow({ where: { id: syncJobId } });
    // ingestConfluence does not call advance(); the stage transition to
    // 'linking' happens when the link handler is dispatched. Today's
    // worker code still leaves stage='ingesting' on the chain row at
    // the end of ingest (post-ATL-058: linkDocsToCode is the one that
    // advances to 'computing' on success). The connection's lastSyncedAt
    // is still bumped — that field survives ATL-058.
    const afterIngestConn = await prisma.confluenceConnection.findUniqueOrThrow({ where: { orgId } });
    expect(afterIngestConn.lastSyncedAt).not.toBeNull();
    expect(afterIngest.status).toBe("active");

    const ingestedPage = await prisma.confluencePage.findFirstOrThrow({
      where: { space: { orgId } },
      include: { docSource: true },
    });
    expect(ingestedPage.docSourceId).not.toBeNull();
    expect(ingestedPage.docSource).not.toBeNull();
    expect(ingestedPage.contentHash).not.toBeNull();

    // ── Stage 2: link ──────────────────────────────────────────────────
    await processLink(makeJob<LinkDocsToCodePayload>({ orgId, parentSyncJobId: syncJobId }));

    const afterLink = await prisma.syncJob.findUniqueOrThrow({ where: { id: syncJobId } });
    expect(afterLink.stage).toBe("computing");
    expect(afterLink.status).toBe("active");

    const match = await prisma.docCodeMatch.findFirstOrThrow({
      where: { orgId, docSourceId: ingestedPage.docSourceId! },
    });
    expect(match.status).toBe("auto_linked");
    expect(match.repoId).toBe(repoId);

    const signals = await prisma.matchSignal.findMany({ where: { matchId: match.id } });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.some((s) => s.type === "repo_url")).toBe(true);

    const log = await prisma.matchDecisionLog.findFirstOrThrow({
      where: { docSourceId: ingestedPage.docSourceId! },
    });
    expect(log.newStatus).toBe("auto_linked");

    // ── Stage 3: compute ───────────────────────────────────────────────
    await processCompute(makeJob<ComputeFreshnessPayload>({ orgId, parentSyncJobId: syncJobId }));

    const afterCompute = await prisma.syncJob.findUniqueOrThrow({ where: { id: syncJobId } });
    expect(afterCompute.status).toBe("done");
    expect(afterCompute.completedAt).not.toBeNull();
    expect(afterCompute.error).toBeNull();

    const freshState = await prisma.docFreshnessState.findUniqueOrThrow({
      where: { orgId_docSourceId: { orgId, docSourceId: ingestedPage.docSourceId! } },
    });
    expect(["fresh", "drifting", "stale", "unknown"]).toContain(freshState.state);
    // Trusted match → state is concrete (not "unknown" — that's reserved for
    // untrusted/missing-target rows that the trust gate filters out).
    expect(freshState.state).not.toBe("unknown");
    expect(freshState.matchId).toBe(match.id);
  });

  it("rejection regression: a rejected match wipes FreshnessScore and clears DocFreshnessState (B5.3 + B5.6)", async () => {
    // Reuses the org seeded above. The happy-path test left the chain in a
    // post-compute state with a trusted DocCodeMatch + DocFreshnessState row.
    // Flip the match to 'rejected' (mirrors a reviewer disowning the link)
    // and re-run computeFreshness — the trust gate must:
    //   1. drop the legacy FreshnessScore row, and
    //   2. clear the DocFreshnessState row.
    // Without this, the dashboard keeps surfacing a freshness verdict for a
    // link the human just rejected.
    const ds = await prisma.docSource.findFirstOrThrow({ where: { orgId } });
    const match = await prisma.docCodeMatch.findFirstOrThrow({
      where: { orgId, docSourceId: ds.id },
    });

    // Pre-condition: stage 3 wrote a freshness row for this docSource.
    const before = await prisma.docFreshnessState.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId: ds.id } },
    });
    expect(before).not.toBeNull();

    await prisma.docCodeMatch.update({ where: { id: match.id }, data: { status: "rejected" } });

    await processCompute(makeJob<ComputeFreshnessPayload>({ orgId }));

    const cleared = await prisma.docFreshnessState.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId: ds.id } },
    });
    expect(cleared).toBeNull();

    const page = await prisma.confluencePage.findFirstOrThrow({ where: { docSourceId: ds.id } });
    const scores = await prisma.freshnessScore.findMany({ where: { pageId: page.id } });
    expect(scores).toHaveLength(0);

    // No proposal must have been opened off a rejected match (B5.6 invariant).
    const proposals = await prisma.docUpdateProposal.findMany({ where: { matchId: match.id } });
    expect(proposals).toHaveLength(0);
  });
});
