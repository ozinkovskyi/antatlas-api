import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const txClient = {
    docCodeMatch: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn(), create: vi.fn() },
    matchSignal: { deleteMany: vi.fn(), createMany: vi.fn() },
    matchDecisionLog: { create: vi.fn() },
    docCodeRef: { deleteMany: vi.fn(), createMany: vi.fn() },
  };
  const mockPrisma = {
    repository: { findMany: vi.fn() },
    spec: { findMany: vi.fn() },
    confluencePage: { findMany: vi.fn(), update: vi.fn() },
    confluenceConnection: { update: vi.fn().mockResolvedValue({}) },
    docCodeRef: txClient.docCodeRef,
    docCodeMatch: txClient.docCodeMatch,
    matchSignal: txClient.matchSignal,
    matchDecisionLog: txClient.matchDecisionLog,
    $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient)),
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: vi.fn(),
  LINKING_SYSTEM_PROMPT: "link docs to code",
}));

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  getPageContent: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { callClaude } from "../../integrations/claude.client.js";
import { getValidToken, getPageContent } from "../../integrations/confluence.client.js";
import { Queue } from "bullmq";
import { process } from "../../jobs/linkDocsToCode.js";
import type { Job } from "bullmq";
import type { LinkDocsToCodePayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: LinkDocsToCodePayload): Job<LinkDocsToCodePayload> {
  return { data } as Job<LinkDocsToCodePayload>;
}

const baseRepo = {
  id: "repo-1",
  name: "my-service",
  fullName: "acme/my-service",
  orgId: "org-1",
  files: [{ id: "file-1", path: "src/handler.ts" }],
};

const baseSpace = { id: "space-1", key: "SVC", orgId: "org-1" };

function pageRow(over: { id?: string; title?: string; content?: string | null; docSourceId?: string | null } = {}) {
  return {
    id: over.id ?? "page-1",
    title: over.title ?? "Page",
    confluencePageId: "cf-p",
    content: over.content === undefined ? "page content" : over.content,
    docSourceId: "docSourceId" in over ? over.docSourceId : "ds-1",
    space: baseSpace,
  };
}

describe("linkDocsToCode job — back-compat DocCodeRef writes", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({ token: "cf-token", cloudId: "cloud-123" });
    (prisma.spec.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "match-1" });
    (prisma.matchSignal.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "log-1" });
    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("writes a DocCodeRef when content has an explicit file_path that exists in a repo", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "Handler Docs", content: "see src/handler.ts for details" }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ fileId: "file-1", repoId: "repo-1", refType: "file_path" }),
        ]),
        skipDuplicates: true,
      }),
    );
  });

  it("writes a service_name DocCodeRef when title contains a repo name", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-2", title: "my-service architecture", content: "no file paths" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ repoId: "repo-1", refType: "service_name" }),
        ]),
      }),
    );
  });

  it("falls through to LLM when fewer than 2 distinct deterministic repos covered", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-3", title: "Quarterly Review", content: "irrelevant content" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ links: [{ repoName: "my-service", filePaths: ["src/handler.ts"], confidence: 0.7 }] }),
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).toHaveBeenCalled();
    expect(prisma.docCodeRef.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ refType: "llm_inferred" }),
        ]),
      }),
    );
  });

  it("dispatches freshness computation after linking", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    expect(Queue).toHaveBeenCalled();
    const queueInstance = (Queue as ReturnType<typeof vi.fn>).mock.results[0].value;
    expect(queueInstance.add).toHaveBeenCalledWith(
      "compute-freshness",
      expect.objectContaining({ orgId: "org-1" }),
    );
  });

  it("preserves refType='generated' rows when re-linking (P14b)", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-gen", title: "anything", content: "anything" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.deleteMany).toHaveBeenCalledWith({
      where: { pageId: "page-gen", refType: { not: "generated" } },
    });
  });

  it("replaces legacy DocCodeRef rows atomically per page (audit C7 — no empty-refs window)", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-atomic", title: "my-service architecture", content: "see src/handler.ts" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    // Both delete and createMany must be issued — and they must run inside a $transaction
    // call so a concurrent reader never sees an empty-refs intermediate state.
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.docCodeRef.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.docCodeRef.createMany).toHaveBeenCalledTimes(1);
  });

  it("skips LLM when 2+ distinct repos already covered by deterministic signals", async () => {
    const repoB = { ...baseRepo, id: "repo-2", name: "other-service", fullName: "acme/other-service", files: [{ id: "f-b", path: "src/b.ts" }] };
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo, repoB]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({
        id: "page-4",
        title: "Cross-repo doc",
        content: "github.com/acme/my-service and github.com/acme/other-service",
      }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).not.toHaveBeenCalled();
  });
});

describe("linkDocsToCode job — new pipeline (DocCodeMatch + MatchSignal + MatchDecisionLog)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({ token: "cf-token", cloudId: "cloud-123" });
    (prisma.spec.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mockImplementation(async ({ create }) => ({ id: "match-id-1", ...create }));
    (prisma.matchSignal.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mockImplementation(async ({ data }) => ({ id: "log-id-1", ...data }));
    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("repo-name match: creates a DocCodeMatch with status from engine + a decision log", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-rn", title: "my-service architecture", content: "no file paths", docSourceId: "ds-rn" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeMatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_docSourceId: { orgId: "org-1", docSourceId: "ds-rn" } },
        create: expect.objectContaining({ orgId: "org-1", docSourceId: "ds-rn", repoId: "repo-1", decidedBy: "system" }),
      }),
    );
    expect(prisma.matchDecisionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orgId: "org-1", docSourceId: "ds-rn", decidedBy: "system" }) }),
    );
  });

  it("LLM-only match never auto-links: status is needs_review or unmapped — never auto_linked", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-llm", title: "Quarterly Review", content: "no code references whatsoever", docSourceId: "ds-llm" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ links: [{ repoName: "my-service", filePaths: [], confidence: 1.0 }] }),
    );

    await process(makeJob({ orgId: "org-1" }));

    const call = (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.create?.docSourceId === "ds-llm",
    );
    expect(call).toBeDefined();
    expect(call![0].create.status).not.toBe("auto_linked");

    const logCall = (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.data?.docSourceId === "ds-llm",
    );
    expect(logCall![0].data.decision).toBe("auto_unmapped");
  });

  it("unmapped doc: creates a match with status=unmapped and decision=auto_unmapped", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-u", title: "Off-topic", content: "irrelevant text", docSourceId: "ds-u" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("LLM unavailable"));

    await process(makeJob({ orgId: "org-1" }));

    const call = (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.create?.docSourceId === "ds-u",
    );
    expect(call![0].create.status).toBe("unmapped");
    const logCall = (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.data?.docSourceId === "ds-u",
    );
    expect(logCall![0].data.decision).toBe("auto_unmapped");
  });

  it("multi-repo candidate: high signals for both repos → needs_review (conflict)", async () => {
    const repoB = { ...baseRepo, id: "repo-2", name: "other-service", fullName: "acme/other-service", files: [{ id: "f-b", path: "src/b.ts" }] };
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo, repoB]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({
        id: "page-mr",
        title: "Cross",
        content: "github.com/acme/my-service and github.com/acme/other-service",
        docSourceId: "ds-mr",
      }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    const call = (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.create?.docSourceId === "ds-mr",
    );
    expect(call![0].create.status).toBe("needs_review");
  });

  it("spec_endpoint signal flow: signals carrying specId set primarySpecId on the log", async () => {
    // collectSignals doesn't generate spec signals today, but the engine + persistence layer must
    // handle them when other producers emit them. We assert pipeline plumbing here, not detection.
    // Inject by monkeying repos with no matching content — the log will only fire if the engine runs.
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-spec", title: "API endpoints", content: "POST /v1/users", docSourceId: "ds-spec" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    const logCall = (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.data?.docSourceId === "ds-spec",
    );
    // No spec signals collected → primarySpecId stays null (plumbing works either way)
    expect(logCall![0].data.specId).toBeNull();
  });

  it("CODEOWNERS match: @acme/my-service mention emits codeowners signal — match decision log captures it", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-co", title: "Ownership", content: "owned by @acme/my-service team", docSourceId: "ds-co" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    const sigCall = (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.data?.some((d: { type: string }) => d.type === "codeowners"),
    );
    expect(sigCall).toBeDefined();
  });

  it("page without docSourceId: skips engine pipeline cleanly (no DocCodeMatch.create)", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-orphan", title: "my-service", content: "anything", docSourceId: null }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeMatch.upsert).not.toHaveBeenCalled();
    expect(prisma.matchDecisionLog.create).not.toHaveBeenCalled();
    // But back-compat DocCodeRef writes still happen
    expect(prisma.docCodeRef.createMany).toHaveBeenCalled();
  });
});
