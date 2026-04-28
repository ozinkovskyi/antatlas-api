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

  it("preserves refType='generated' rows when re-linking (P14b / G2)", async () => {
    // Audit C3: generateDocs writes DocCodeRef with refType='generated'. The
    // re-link job must NOT wipe those — only refs it owns. Two checks:
    // (1) deleteMany scopes by refType: { not: "generated" }
    // (2) createMany never re-introduces a row with refType="generated"
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-gen", title: "my-service architecture", content: "see src/handler.ts and github.com/acme/my-service" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ links: [{ repoName: "my-service", filePaths: ["src/handler.ts"], confidence: 0.6 }] }),
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.deleteMany).toHaveBeenCalledWith({
      where: { pageId: "page-gen", refType: { not: "generated" } },
    });

    const createCall = (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(createCall).toBeDefined();
    const refTypes = (createCall![0].data as Array<{ refType: string }>).map((r) => r.refType);
    expect(refTypes).not.toContain("generated");
  });

  it("never bulk-deletes DocCodeRef across pages — every delete rides a per-page tx (B3.6 / audit C7 regression)", async () => {
    // Specifically guards against a future "optimization" that would issue a
    // top-level prisma.docCodeRef.deleteMany({ where: { pageId: { in: ids } } })
    // before the per-page loop. With N pages, the invariant is:
    //   - exactly N deleteMany calls (one per page)
    //   - exactly N $transaction calls that fire a deleteMany inside them
    //   - zero deleteMany calls outside any $transaction
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-a", title: "my-service docs", content: "see src/handler.ts" }),
      pageRow({ id: "page-b", title: "my-service ops", content: "see src/handler.ts again" }),
      pageRow({ id: "page-c", title: "my-service api", content: "see src/handler.ts once more" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    let insideTxDepth = 0;
    const deleteCallsInsideTx: number[] = [];
    const deleteCallsOutsideTx: number[] = [];

    const $tx = prisma.$transaction as ReturnType<typeof vi.fn>;
    $tx.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      insideTxDepth += 1;
      try {
        return await fn({
          docCodeMatch: prisma.docCodeMatch,
          matchSignal: prisma.matchSignal,
          matchDecisionLog: prisma.matchDecisionLog,
          docCodeRef: prisma.docCodeRef,
        });
      } finally {
        insideTxDepth -= 1;
      }
    });

    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (insideTxDepth > 0) {
        deleteCallsInsideTx.push(Date.now());
      } else {
        deleteCallsOutsideTx.push(Date.now());
      }
      return { count: 0 };
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(deleteCallsOutsideTx).toEqual([]);
    expect(deleteCallsInsideTx).toHaveLength(3);
  });

  it("replaces legacy DocCodeRef rows atomically per page (audit C7 / G3 — no empty-refs window)", async () => {
    // Race-window guard: between deleteMany() and createMany(), a concurrent
    // computeFreshness reader must NEVER observe an empty-refs state. The
    // protection is that both writes run inside the SAME $transaction
    // callback. We assert order by tracking call timestamps relative to
    // $transaction invocations.
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-atomic", title: "my-service architecture", content: "see src/handler.ts" }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    // Track which $transaction call each delete/create happened inside.
    const txCallIndexAtDelete: number[] = [];
    const txCallIndexAtCreate: number[] = [];
    let currentTxIndex = -1;
    const $tx = prisma.$transaction as ReturnType<typeof vi.fn>;
    $tx.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      currentTxIndex += 1;
      const myIndex = currentTxIndex;
      // wrap the inner mocks to record which tx they fired in
      const originalDelete = (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).getMockImplementation();
      const originalCreate = (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).getMockImplementation();
      (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockImplementationOnce(async (args: unknown) => {
        txCallIndexAtDelete.push(myIndex);
        return originalDelete ? originalDelete(args) : { count: 0 };
      });
      (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mockImplementationOnce(async (args: unknown) => {
        txCallIndexAtCreate.push(myIndex);
        return originalCreate ? originalCreate(args) : { count: 0 };
      });
      return fn({
        docCodeMatch: prisma.docCodeMatch,
        matchSignal: prisma.matchSignal,
        matchDecisionLog: prisma.matchDecisionLog,
        docCodeRef: prisma.docCodeRef,
      });
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.docCodeRef.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.docCodeRef.createMany).toHaveBeenCalledTimes(1);
    // Both writes happen inside the SAME $transaction invocation index.
    expect(txCallIndexAtDelete).toHaveLength(1);
    expect(txCallIndexAtCreate).toHaveLength(1);
    expect(txCallIndexAtDelete[0]).toBe(txCallIndexAtCreate[0]);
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

  it("spec_endpoint E2E: page content mentioning a known spec endpoint produces a match with specId set (G1)", async () => {
    // Drives collectSpecSignals → decide() → persistMatchDecision via the real
    // worker flow. Asserts: (a) signals are emitted with specId, (b) the
    // upserted DocCodeMatch carries specId, (c) MatchSignal rows include the
    // spec_endpoint type and value, (d) the decision log records primarySpecId.
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.spec.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "spec-1",
        title: "Users API",
        summary: {
          endpoints: ["/v1/users", "/v1/users/{id}"],
          schemas: ["UserProfile"],
          operationIds: ["listUsers", "createUser"],
        },
      },
    ]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({
        id: "page-spec",
        title: "Users API guide",
        content: "GET /v1/users returns users; see also operationId listUsers and createUser",
        docSourceId: "ds-spec",
      }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    const upsert = (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.create?.docSourceId === "ds-spec",
    );
    expect(upsert).toBeDefined();
    expect(upsert![0].create.specId).toBe("spec-1");
    expect(upsert![0].create.repoId).toBeNull();
    expect(upsert![0].create.status).toBe("auto_linked");

    const signalCall = (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(signalCall).toBeDefined();
    const types = (signalCall![0].data as Array<{ type: string; value: string }>).map((s) => s.type);
    expect(types).toEqual(expect.arrayContaining(["spec_endpoint", "operation_id"]));

    const logCall = (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.data?.docSourceId === "ds-spec",
    );
    expect(logCall![0].data.specId).toBe("spec-1");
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

describe("linkDocsToCode job — syncStage gate (B5.4)", () => {
  // Mirror of B5.1's gate on computeFreshness. linkDocsToCode is the middle
  // stage of the sync chain; a targeted relink (pageIds present) is a side
  // channel and must not advance/close the connection's syncStage. Without
  // these gates a future side-channel dispatch (e.g. mirror of B4.5's edit-
  // triggered recompute) would prematurely flip syncStage="computing" or
  // syncStage="done" mid-sync.
  let prisma: ReturnType<typeof makePrisma>;
  let queueAdd: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    queueAdd = vi.fn();
    (Queue as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      add: queueAdd,
      close: vi.fn(),
    }));
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({ token: "cf-token", cloudId: "cloud-123" });
    (prisma.spec.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mockImplementation(async ({ create }) => ({ id: "match-1", ...create }));
    (prisma.matchSignal.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mockImplementation(async ({ data }) => ({ id: "log-1", ...data }));
    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));
  });

  it("org-wide success advances syncStage='computing' and dispatches a non-targeted compute", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "my-service", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        data: { syncStage: "computing" },
      }),
    );
    expect(queueAdd).toHaveBeenCalledWith("compute-freshness", { orgId: "org-1" });
  });

  it("targeted success does NOT touch syncStage and forwards pageIds to compute", async () => {
    // A side-channel link must keep the chain side-channel: the downstream
    // computeFreshness needs the pageIds too, otherwise B5.1's gate (which
    // checks pageIds presence) would treat the compute as org-wide and write
    // syncStage="done" — defeating this gate.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "my-service", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1", pageIds: ["page-1"] }));

    expect(prisma.confluenceConnection.update).not.toHaveBeenCalled();
    expect(queueAdd).toHaveBeenCalledWith("compute-freshness", { orgId: "org-1", pageIds: ["page-1"] });
  });

  it("org-wide error writes syncStage='done' with syncError and re-throws", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("DB down"));

    await expect(process(makeJob({ orgId: "org-1" }))).rejects.toThrow("DB down");

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        data: expect.objectContaining({ syncStage: "done", syncError: "DB down" }),
      }),
    );
  });

  it("targeted error does NOT touch syncStage but still re-throws", async () => {
    // A side-channel link failure must surface as a job failure (BullMQ retry
    // semantics) without prematurely closing out the in-flight org sync.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("transient"));

    await expect(process(makeJob({ orgId: "org-1", pageIds: ["page-1"] }))).rejects.toThrow("transient");

    expect(prisma.confluenceConnection.update).not.toHaveBeenCalled();
  });
});
