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

vi.mock("../../integrations/claude.client.js", () => ({
  callClaudeExtended: vi.fn(),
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
import { callClaudeExtended } from "../../integrations/claude.client.js";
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
    (callClaudeExtended as ReturnType<typeof vi.fn>).mockResolvedValue("<p>generated</p>");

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

    expect(callClaudeExtended).not.toHaveBeenCalled();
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
});
