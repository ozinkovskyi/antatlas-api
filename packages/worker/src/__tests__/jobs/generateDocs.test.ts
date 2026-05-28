// M3 / N6 — generateDocs writes a `system_generated` signal at weight 1.0 and
// routes through persistMatchDecision so the resulting DocCodeMatch is auto_linked.
//
// generateDocs is the only producer outside the linking pipeline that creates
// matches. If its persist call drifts (wrong signal type, wrong weight, missing
// docSource backfill), AI-generated pages would silently land as needs_review
// and disappear from freshness reporting. This test pins the contract.
//
// N6 audit fix: the signal type is `system_generated`, NOT `manual_override`.
// `manual_override` is reserved for human-confirmed links; conflating the two
// pollutes audit queries that filter on "manually overridden by a reviewer".

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    confluenceSpace: { findUnique: vi.fn() },
    confluenceConnection: { findUnique: vi.fn() },
    serviceNode: { findMany: vi.fn() },
    repository: { findFirst: vi.fn(), findUnique: vi.fn() },
    file: { findMany: vi.fn() },
    docGeneration: { upsert: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    gitHubConnection: { findUnique: vi.fn() },
    confluencePage: { upsert: vi.fn(), update: vi.fn() },
    docCodeRef: { upsert: vi.fn() },
    docSource: { upsert: vi.fn() },
    freshnessScore: { create: vi.fn() },
    organizationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  searchPageByTitle: vi.fn(),
  createPage: vi.fn(),
}));

vi.mock("../../integrations/github.client.js", () => ({
  getInstallationToken: vi.fn(),
  getFileContent: vi.fn(),
}));

// v2 — generateDocs now goes through `makeExtendedRoleCaller("docgen", ...)`
// which returns a `(systemPrompt, userMessage) => Promise<string>` caller.
// We mock the factory to return a single shared spy so existing assertions
// like `not.toHaveBeenCalled()` keep working.
const mockDocgenCaller = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/claude.client.js", () => ({
  makeExtendedRoleCaller: vi.fn(() => mockDocgenCaller),
  DOC_GENERATION_SYSTEM_PROMPT: "system-prompt",
  DOC_SECTION_PROMPTS: {
    overview: "describe overview",
    architecture: "describe architecture",
    tech_stack: "describe tech stack",
    getting_started: "describe getting started",
    feature_flow: "describe feature flow",
    api_surface: "describe api surface",
    data_model: "describe data model",
    deployment: "describe deployment",
    configuration: "describe configuration",
    observability: "describe observability",
    known_limitations: "describe known limitations",
  },
}));
// PrismaUsageRecorder is constructed but its `recordCall` is never invoked
// here (the docgen-caller mock skips the underlying HTTP path).
vi.mock("../../integrations/metered.js", () => ({
  PrismaUsageRecorder: vi.fn(() => ({
    checkQuota: vi.fn(),
    recordCall: vi.fn(),
  })),
}));

vi.mock("../../matching/persistMatchDecision.js", () => ({
  persistMatchDecision: vi.fn(),
}));

import { PrismaClient } from "@prisma/client";
import {
  getValidToken,
  searchPageByTitle,
  createPage,
} from "../../integrations/confluence.client.js";
import {
  getInstallationToken,
  getFileContent,
} from "../../integrations/github.client.js";
// v2 — direct callClaudeExtended import dropped; assertions use mockDocgenCaller.
import { persistMatchDecision } from "../../matching/persistMatchDecision.js";
import { process as runGenerateDocs } from "../../jobs/generateDocs.js";
import type { Job } from "bullmq";
import type { GenerateDocsPayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: GenerateDocsPayload): Job<GenerateDocsPayload> {
  return { data } as Job<GenerateDocsPayload>;
}

describe("generateDocs — M3/N6 routes system_generated signal through persistMatchDecision", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Make the per-section delay (7s) and per-page delay (1s) instantaneous so
    // the test runs in real time without 11 × 7s real waits.
    vi.stubGlobal("setTimeout", ((fn: () => void) => {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);

    prisma = makePrisma();

    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({ token: "cf-token", cloudId: "cloud-123" });
    (searchPageByTitle as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (createPage as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "cf-page-99" });
    (getInstallationToken as ReturnType<typeof vi.fn>).mockResolvedValue("gh-token");
    (getFileContent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("file not found"));
    mockDocgenCaller.mockResolvedValue("<p>generated</p>");

    (prisma.confluenceSpace.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "space-1",
      orgId: "org-1",
      confluenceSpaceId: "cf-space-1",
    });
    (prisma.confluenceConnection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      scopes: ["write:page:confluence"],
    });
    (prisma.gitHubConnection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      installationId: BigInt(1),
    });
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "svc-1",
        orgId: "org-1",
        name: "payments",
        repoId: "repo-1",
        basePath: null,
        metadata: { repoFullName: "acme/payments", language: "typescript" },
      },
    ]);
    (prisma.repository.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      language: "typescript",
    });
    (prisma.repository.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docGeneration.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docGeneration.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.docGeneration.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "page-99",
      docSourceId: null,
    });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.docCodeRef.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.docSource.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "ds-99",
      orgId: "org-1",
    });
    (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (persistMatchDecision as ReturnType<typeof vi.fn>).mockResolvedValue({
      matchId: "match-99",
      decisionLogId: "log-99",
    });
    // The noLLMMode test below overrides organizationSettings.findUnique to
    // return { noLLMMode: true } and vi.clearAllMocks doesn't reset
    // mockResolvedValue — so without this reset, every test that runs
    // after noLLMMode silently inherits "LLM disabled" state and bails
    // before writing anything. Explicit reset keeps tests independent.
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls persistMatchDecision exactly once with a single system_generated signal at weight 1.0", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    expect(persistMatchDecision).toHaveBeenCalledTimes(1);
    const call = (persistMatchDecision as ReturnType<typeof vi.fn>).mock.calls[0];
    const input = call![1];
    expect(input.orgId).toBe("org-1");
    expect(input.docSourceId).toBe("ds-99");
    expect(input.signals).toHaveLength(1);
    expect(input.signals[0]).toMatchObject({
      type: "system_generated",
      weight: 1.0,
      repoId: "repo-1",
      source: "doc-generator",
    });
    // N6 regression: must NOT use manual_override — that label is reserved for
    // human-confirmed matches. Mixing the two breaks audit queries.
    expect(input.signals[0].type).not.toBe("manual_override");
  });

  it("passes a decision through whose engine output is auto_linked (system_generated weight 1.0 → score 100)", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    const call = (persistMatchDecision as ReturnType<typeof vi.fn>).mock.calls[0];
    const input = call![1];
    expect(input.decision.status).toBe("auto_linked");
    expect(input.decision.primaryRepoId).toBe("repo-1");
    expect(input.reason).toBe("doc-generator created this page");
  });

  it("backfills DocSource via upsert and links ConfluencePage.docSourceId before persisting", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    expect(prisma.docSource.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          orgId_provider_externalId: {
            orgId: "org-1",
            provider: "confluence",
            externalId: "cf-page-99",
          },
        },
      }),
    );
    expect(prisma.confluencePage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "page-99" },
        data: { docSourceId: "ds-99" },
      }),
    );
  });

  it("dual-writer invariant: a successful run writes BOTH the legacy DocCodeRef AND the engine DocCodeMatch, targeting the same repoId (P1.4)", async () => {
    // Audit C3: generateDocs is the only producer that writes a legacy DocCodeRef
    // alongside an engine-routed DocCodeMatch. The two rows track ORTHOGONAL
    // concerns: refType='generated' powers the freshness API's isAiGenerated
    // flag (content review), while DocCodeMatch + system_generated powers the
    // trust gate (link review). A future refactor that drops either side will
    // silently break a different downstream — this test catches both directions.
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    expect(prisma.docCodeRef.upsert).toHaveBeenCalledTimes(1);
    const refCall = (prisma.docCodeRef.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(refCall.create).toMatchObject({ repoId: "repo-1", refType: "generated", confidence: 1.0 });

    expect(persistMatchDecision).toHaveBeenCalledTimes(1);
    const persistInput = (persistMatchDecision as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(persistInput.signals[0].repoId).toBe("repo-1");

    // Both paths must agree on the target repo. Drift between them would mean
    // freshness UI ("AI-generated") and trust gate ("link to repo X") show
    // different repos for the same page.
    expect(refCall.create.repoId).toBe(persistInput.signals[0].repoId);
  });

  it("dry-run path skips Confluence write and the persistMatchDecision call entirely", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: true,
      }),
    );

    expect(createPage).not.toHaveBeenCalled();
    expect(persistMatchDecision).not.toHaveBeenCalled();
  });

  it("P2.10 — refuses doc generation when noLLMMode=true: marks DocGeneration failed, calls neither LLM nor Confluence", async () => {
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      categoryWeights: null,
      relevanceThreshold: null,
      driftingMaxDays: null,
      noLLMMode: true,
    });

    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    expect(mockDocgenCaller).not.toHaveBeenCalled();
    expect(createPage).not.toHaveBeenCalled();
    expect(persistMatchDecision).not.toHaveBeenCalled();
    // The dashboard surface (DocGeneration) is updated to failed with a
    // human-readable reason, so the requesting user can see what happened
    // instead of the job appearing to complete silently.
    expect(prisma.docGeneration.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_title: { orgId: "org-1", title: expect.stringContaining("payments") } },
        create: expect.objectContaining({ status: "failed" }),
      }),
    );
  });

  // ─── dry-run void shape (the bug fixed in 5ae8f08) ──────────────────
  //
  // The void bug: dashboard click → API forwarded undefined dryRun → worker
  // defaulted to dry-run → flipped DocGeneration.status='created' WHILE
  // writing nothing else. UndocumentedPage hides on 'created' → row gone,
  // doc absent everywhere. Tests below pin every silent half of that
  // behaviour so a regression to the same shape is caught at this layer
  // even if the API default is reverted.

  it("dry-run: DocGeneration is still flipped to 'created' (the load-bearing fact that hid the row)", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: true,
      }),
    );
    // The "completion" update IS still issued in dry-run — that's why the
    // Undocumented page hides the row. Pinning this so a test for "dry-run
    // does nothing" doesn't accidentally claim the wrong thing.
    const updateCalls = (prisma.docGeneration.update as ReturnType<typeof vi.fn>).mock.calls;
    const completionCall = updateCalls.find((c) => c[0]?.data?.status === "created");
    expect(completionCall).toBeDefined();
    expect(completionCall![0].data.progress).toBe(100);
  });

  it("dry-run: confluencePageId is NOT set on the DocGeneration update (the orphan signature)", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: true,
      }),
    );
    const updateCalls = (prisma.docGeneration.update as ReturnType<typeof vi.fn>).mock.calls;
    const completionCall = updateCalls.find((c) => c[0]?.data?.status === "created");
    expect(completionCall).toBeDefined();
    // The DB-level signature of a dry-run-tainted row: status=created with
    // a NULL confluencePageId. A SELECT for these is the cleanup query.
    expect(completionCall![0].data.confluencePageId).toBeUndefined();
  });

  it("dry-run: NONE of the artifact writes happen (ConfluencePage / DocSource / DocCodeRef / FreshnessScore)", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: true,
      }),
    );
    expect(prisma.confluencePage.upsert).not.toHaveBeenCalled();
    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
    expect(prisma.docSource.upsert).not.toHaveBeenCalled();
    expect(prisma.docCodeRef.upsert).not.toHaveBeenCalled();
    expect(prisma.freshnessScore.create).not.toHaveBeenCalled();
  });

  it("publish path writes the full 6-step chain that makes the doc surface on Freshness", async () => {
    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    // 1. Confluence-side draft
    expect(createPage).toHaveBeenCalledTimes(1);
    // 2. ConfluencePage row (with confluencePageId from createPage)
    expect(prisma.confluencePage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId_confluencePageId: { spaceId: "space-1", confluencePageId: "cf-page-99" } },
        create: expect.objectContaining({ status: "draft", confluencePageId: "cf-page-99" }),
      }),
    );
    // 3. DocSource backfill
    expect(prisma.docSource.upsert).toHaveBeenCalledTimes(1);
    // 4. ConfluencePage.docSourceId link-up
    expect(prisma.confluencePage.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { docSourceId: "ds-99" } }),
    );
    // 5. Legacy DocCodeRef carries the isAiGenerated flag
    expect(prisma.docCodeRef.upsert).toHaveBeenCalledTimes(1);
    // 6. Engine match (dual-writer with ref above)
    expect(persistMatchDecision).toHaveBeenCalledTimes(1);
    // 7. FreshnessScore so the doc surfaces with score='fresh' immediately
    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pageId: "page-99", score: "fresh", staleDays: 0 }),
      }),
    );
    // 8. Final DocGeneration update carries confluencePageId — the fingerprint
    //    of a real publish (vs the dry-run signature with confluencePageId=null).
    const updateCalls = (prisma.docGeneration.update as ReturnType<typeof vi.fn>).mock.calls;
    const completion = updateCalls.find((c) => c[0]?.data?.status === "created");
    expect(completion).toBeDefined();
    expect(completion![0].data.confluencePageId).toBe("cf-page-99");
  });

  // ─── recently-created skip trap ─────────────────────────────────────
  //
  // Worker line 209: if the existing DocGeneration is status='created' AND
  // updatedAt within 7 days, the worker skips. That's correct caching for a
  // real publish, but combined with a previous dry-run-tainted row it traps
  // the user — they click again, the worker says "skipping — recently
  // generated", nothing happens. The cleanup story for the void bug is to
  // delete those rows; this test pins the skip so anyone debugging the
  // trap sees the contract.

  it("recently-generated skip: a previous status='created' within 7 days short-circuits a fresh attempt", async () => {
    (prisma.docGeneration.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      title: "payments — Technical Documentation",
      status: "created",
      updatedAt: new Date(),
      confluencePageId: null, // dry-run-tainted shape
    });

    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    // Worker bails before LLM / Confluence / engine work — the user's
    // re-attempt does nothing until the orphan row is cleared.
    expect(mockDocgenCaller).not.toHaveBeenCalled();
    expect(createPage).not.toHaveBeenCalled();
    expect(persistMatchDecision).not.toHaveBeenCalled();
    expect(prisma.confluencePage.upsert).not.toHaveBeenCalled();
  });

  it("8-day-old previous 'created' row does NOT trigger the skip (cache window respects freshness)", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    (prisma.docGeneration.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      title: "payments — Technical Documentation",
      status: "created",
      updatedAt: eightDaysAgo,
      confluencePageId: "cf-old-1",
    });

    await runGenerateDocs(
      makeJob({
        orgId: "org-1",
        spaceId: "space-1",
        parentPageId: null,
        serviceNodeIds: ["svc-1"],
        dryRun: false,
      }),
    );

    // Past the 7-day window → fresh publish runs.
    expect(createPage).toHaveBeenCalledTimes(1);
    expect(persistMatchDecision).toHaveBeenCalledTimes(1);
  });
});
