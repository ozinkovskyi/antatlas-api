// S2.3 — Doc-edit round-trip integration test.
//
// Demonstrates the user-visible promise: when a doc is stale because code has
// moved, editing the doc to catch up flips the freshness state back to fresh
// within one job cycle (and writes a transition row recording the flip).
//
// Real Postgres only. Skipped when DATABASE_URL points at the unit-test stub.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  getPageContent: vi.fn(),
  listSpaces: vi.fn(),
  listPages: vi.fn(),
}));

vi.mock("../../integrations/claude.client.js", () => ({
  // Distinguish prompts by the system string so the LINKING path gets JSON
  // and the SUMMARY path gets prose with a valid Sources footer.
  callClaude: vi.fn().mockImplementation((system: string) => {
    if (system === "link") return Promise.resolve('{"links":[]}');
    return Promise.resolve(
      "Doc may be stale because the matched code moved.\n\nSources: events=[], signals=[]",
    );
  }),
  LINKING_SYSTEM_PROMPT: "link",
  SUMMARY_SYSTEM_PROMPT: "summary",
  modelForRole: vi.fn(() => "test-model"),
  makeRoleCaller: vi.fn(() =>
    vi.fn().mockResolvedValue(
      "Doc may be stale because the matched code moved.\n\nSources: events=[], signals=[]",
    ),
  ),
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
  getPageContent,
} from "../../integrations/confluence.client.js";
import { processConfluencePageEvent } from "../../jobs/processConfluencePageEvent.js";
import { process as processLink } from "../../jobs/linkDocsToCode.js";
import { process as processCompute } from "../../jobs/computeFreshness.js";
import type {
  ProcessConfluencePageEventPayload,
  LinkDocsToCodePayload,
  ComputeFreshnessPayload,
} from "@antatlas/shared";

const FAKE_DB_URL = "postgresql://test:test@localhost:5432/test";
const SKIP = !process.env.DATABASE_URL || process.env.DATABASE_URL === FAKE_DB_URL;

function makeJob<T>(data: T, jobId: string = "job-1"): Job<T> {
  return {
    id: jobId,
    data,
    updateProgress: vi.fn().mockResolvedValue(undefined),
  } as unknown as Job<T>;
}

describe.skipIf(SKIP)("doc-edit round-trip — code drifts then doc catches up (S2.3)", () => {
  const prisma = new PrismaClient();
  const RUN_ID = `rt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let orgId: string;
  let repoId: string;
  let confluencePageId: string;       // external (Atlassian) id
  let internalPageId: string;          // our DB row id
  let docSourceId: string;
  let matchId: string;
  let eventId: string;

  beforeAll(async () => {
    // ─── Seed: org + repo + file + Confluence space + page ───────────────
    const org = await prisma.organization.create({
      data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-${RUN_ID}` },
    });
    orgId = org.id;

    const repo = await prisma.repository.create({
      data: {
        orgId,
        githubRepoId: BigInt(Math.floor(Math.random() * 2 ** 31)),
        name: `widgets-${RUN_ID}`,
        fullName: `acme/widgets-${RUN_ID}`,
        defaultBranch: "main",
      },
    });
    repoId = repo.id;

    // The event-driven freshness path queries RepoChangeEvent + ChangedFileSignal
    // keyed on (repoId, authoredAt). It does NOT need a File row — those drive
    // only the legacy date-based path. Skipping the File seed keeps this test
    // focused on the new code path.

    const space = await prisma.confluenceSpace.create({
      data: {
        orgId,
        confluenceSpaceId: `sp-${RUN_ID}`,
        key: "ENG",
        name: "Engineering",
        type: "global",
      },
    });
    confluencePageId = `pg-${RUN_ID}`;

    // DocSource shared by the page + match.
    const docSource = await prisma.docSource.create({
      data: {
        orgId,
        provider: "confluence",
        externalId: confluencePageId,
        title: "Widgets API guide",
        url: `https://${RUN_ID}.atlassian.net/wiki/spaces/ENG/pages/${confluencePageId}`,
      },
    });
    docSourceId = docSource.id;

    const page = await prisma.confluencePage.create({
      data: {
        spaceId: space.id,
        confluencePageId,
        docSourceId,
        title: "Widgets API guide",
        // Doc baseline: updated AFTER the initial commit timeline so we start fresh.
        lastUpdatedAt: new Date("2026-04-15T00:00:00Z"),
        status: "current",
      },
    });
    internalPageId = page.id;

    // Confirmed match — strongest trust, freshness eligible.
    const match = await prisma.docCodeMatch.create({
      data: {
        orgId,
        docSourceId,
        repoId,
        status: "confirmed",
        docType: "service",
        score: 95,
      },
    });
    matchId = match.id;

    // Confluence client mocks for the webhook step.
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "stub-token",
      cloudId: `cloud-${RUN_ID}`,
      siteUrl: `https://${RUN_ID}.atlassian.net`,
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // Each `it` reuses the seeded org but starts from a clean transition log
    // and a "fresh" freshness state. We also drop any RepoChangeEvent rows
    // from previous runs so we can synthesise the drift trigger explicitly.
    await prisma.docFreshnessStateTransition.deleteMany({ where: { orgId } });
    await prisma.docFreshnessState.deleteMany({ where: { orgId } });
    await prisma.repoChangeEvent.deleteMany({ where: { orgId } });
    await prisma.confluencePage.update({
      where: { id: internalPageId },
      data: { lastUpdatedAt: new Date("2026-04-15T00:00:00Z") },
    });
  });

  it("round-trip: code change → drifting/stale; doc edit → fresh; two transition rows recorded", async () => {
    // ── Step 1: baseline computeFreshness — should be fresh (no drift) ───
    await processCompute(makeJob<ComputeFreshnessPayload>({ orgId }));
    const baseline = await prisma.docFreshnessState.findUniqueOrThrow({
      where: { orgId_docSourceId: { orgId, docSourceId } },
    });
    expect(baseline.state).toBe("fresh");
    const baselineTransitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "asc" },
    });
    expect(baselineTransitions).toHaveLength(1);
    expect(baselineTransitions[0]).toMatchObject({ fromState: null, toState: "fresh" });

    // ── Step 2: a code commit lands AFTER the doc was last updated ────────
    // We write the RepoChangeEvent + ChangedFileSignal directly (same shape
    // processPushEvent + classifyChange would produce). Weight is high enough
    // to clear the relevance threshold.
    const codeChangeDate = new Date("2026-05-10T00:00:00Z");
    const event = await prisma.repoChangeEvent.create({
      data: {
        orgId,
        repoId,
        commitSha: `sha-${RUN_ID}-1`,
        ref: "refs/heads/main",
        parentSha: null,
        authorLogin: "alice",
        authoredAt: codeChangeDate,
        source: "push",
        commitKind: "feat",
        commitHeadline: "feat: rename /widgets to /items",
      },
    });
    eventId = event.id;
    await prisma.changedFileSignal.create({
      data: {
        orgId,
        eventId,
        filePath: "routes/widgets.ts",
        changeKind: "modified",
        category: "api",
        weight: 1.0,
      },
    });

    // ── Step 3: run computeFreshness — state flips fresh → stale ─────────
    await processCompute(makeJob<ComputeFreshnessPayload>({ orgId }));
    const afterCode = await prisma.docFreshnessState.findUniqueOrThrow({
      where: { orgId_docSourceId: { orgId, docSourceId } },
    });
    // The exact non-fresh state depends on date math; assert "no longer fresh".
    expect(afterCode.state).not.toBe("fresh");
    expect(["drifting", "stale"]).toContain(afterCode.state);

    const driftTransitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "asc" },
    });
    expect(driftTransitions).toHaveLength(2);
    expect(driftTransitions[1]).toMatchObject({
      fromState: "fresh",
      toState: afterCode.state,
      // Top-weight event id from decideFreshnessFromEvents.evidenceEventIds[0].
      triggerEventId: eventId,
    });

    // ── Step 4: doc edit — Confluence webhook fires ──────────────────────
    // Simulate the page being edited (body now reflects the new endpoint
    // name). processConfluencePageEvent updates lastUpdatedAt + enqueues
    // LINK_DOCS_TO_CODE. We capture the queue add and run linkDocsToCode +
    // computeFreshness ourselves to drive the chain synchronously.
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      `# Widgets API guide\n\nNow served at /items. See routes/widgets.ts in acme/widgets-${RUN_ID}.`,
    );
    const docEditDate = new Date("2026-05-11T00:00:00Z");                  // AFTER the code change
    const webhookResult = await processConfluencePageEvent(
      makeJob<ProcessConfluencePageEventPayload>({
        orgId,
        confluencePageId,
        eventType: "page_updated",
        occurredAt: docEditDate.toISOString(),
      }),
    );
    expect(webhookResult.updated).toBe(true);

    // ── Step 5: re-link + re-compute synchronously ───────────────────────
    await processLink(makeJob<LinkDocsToCodePayload>({ orgId, pageIds: [internalPageId] }));
    await processCompute(makeJob<ComputeFreshnessPayload>({ orgId, pageIds: [internalPageId] }));

    // ── Step 6: assert the doc edit unstuck staleness ────────────────────
    const finalState = await prisma.docFreshnessState.findUniqueOrThrow({
      where: { orgId_docSourceId: { orgId, docSourceId } },
    });
    expect(finalState.state).toBe("fresh");

    const allTransitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "asc" },
    });
    expect(allTransitions).toHaveLength(3);
    expect(allTransitions.map((t) => ({ from: t.fromState, to: t.toState }))).toEqual([
      { from: null, to: "fresh" },
      { from: "fresh", to: afterCode.state },
      { from: afterCode.state, to: "fresh" },
    ]);

    // ── Step 7: match still confirmed (re-link didn't disturb it) ────────
    const finalMatch = await prisma.docCodeMatch.findUniqueOrThrow({ where: { id: matchId } });
    expect(finalMatch.status).toBe("confirmed");
  });
});
