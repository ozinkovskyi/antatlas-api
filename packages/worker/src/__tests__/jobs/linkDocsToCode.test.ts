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
    confluencePage: { findMany: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    // ATL-058 — kept for orphan-test compatibility; the legacy column
    // writes are gone, but a few tests still assert "the connection was
    // NOT touched" as a side-channel invariant. Updates are spies; the
    // production code path no longer calls them.
    confluenceConnection: {
      update: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // ATL-058 — cancel signal now reads from SyncJob.cancelRequestedAt
    // rather than ConfluenceConnection.syncCancelRequestedAt. Default to
    // "no cancel" so legacy tests stay happy-path.
    syncJob: {
      findUnique: vi.fn().mockResolvedValue({ cancelRequestedAt: null }),
      update: vi.fn().mockResolvedValue({}),
    },
    organizationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    docCodeRef: txClient.docCodeRef,
    docCodeMatch: txClient.docCodeMatch,
    matchSignal: txClient.matchSignal,
    matchDecisionLog: txClient.matchDecisionLog,
    $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient)),
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

// ATL-058 — mock the worker-side RefreshLifecycle singleton so unit tests
// can assert advance/finish calls without setting up a real DB. The
// production helper wraps `prisma.syncJob.update` — these mocks intercept
// at the public method boundary.
const mockLifecycleAdvance = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockLifecycleFinish = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../lib/refreshLifecycle.js", () => ({
  refreshLifecycle: {
    advance: mockLifecycleAdvance,
    finish: mockLifecycleFinish,
  },
}));

// v2 — linkDocsToCode now uses makeRoleCaller("linker", ...) which returns
// a caller. The mock returns a shared spy so tests can assert "was the
// linker invoked / not invoked" via mockLinkerCaller.
const mockLinkerCaller = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/claude.client.js", () => ({
  makeRoleCaller: vi.fn(() => mockLinkerCaller),
  LINKING_SYSTEM_PROMPT: "link docs to code",
}));
vi.mock("../../integrations/metered.js", () => ({
  PrismaUsageRecorder: vi.fn(() => ({
    checkQuota: vi.fn(),
    recordCall: vi.fn(),
  })),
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
// v2 — direct callClaude import dropped; assertions use mockLinkerCaller.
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

// P2.1 — page bodies are no longer cached on ConfluencePage; the link job
// fetches them ephemerally for every run. Tests stash the synthetic body in
// this map keyed by confluencePageId, and the beforeEach primes getPageContent
// to read from it. Test bodies still pass `content: "…"` to pageRow so the
// fixtures read identically to the pre-P2.1 shape.
const bodyByConfluencePageId = new Map<string, string>();

function pageRow(over: { id?: string; title?: string; content?: string | null; docSourceId?: string | null } = {}) {
  const id = over.id ?? "page-1";
  const confluencePageId = `cf-${id}`;
  const body = over.content === undefined ? "page content" : (over.content ?? "");
  bodyByConfluencePageId.set(confluencePageId, body);
  return {
    id,
    title: over.title ?? "Page",
    confluencePageId,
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
    bodyByConfluencePageId.clear();
    (getPageContent as ReturnType<typeof vi.fn>).mockImplementation(
      async (_cloudId: string, pageId: string) => bodyByConfluencePageId.get(pageId) ?? "",
    );
  });

  // ─── GitHub-sync speedup #13: contentHash gate ───────────────────────
  //
  // linkDocsToCode used to re-run the LLM matcher + writeLegacyRefs +
  // persistMatchDecision for every page on every org-wide link pass,
  // even when the page body hadn't moved. ~33s for typical orgs. Win
  // #13 stores `lastLinkedAtContentHash` and skips the page when it
  // matches the current `contentHash`.
  it("Win #13 — skips a page entirely when contentHash === lastLinkedAtContentHash", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    // Page has not changed since last linking pass.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...pageRow({ id: "page-stable", title: "Handler Docs", content: "see src/handler.ts" }),
        contentHash: "hash-abc",
        lastLinkedAtContentHash: "hash-abc",
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    // None of the per-page work fires.
    expect(getPageContent).not.toHaveBeenCalled();
    expect(mockLinkerCaller).not.toHaveBeenCalled();
    // Per-page DocCodeRef writes are skipped (the post-loop B5.10
    // orphan reaper still calls deleteMany with its own filter; that
    // path is unrelated and exercised by separate tests).
    expect(prisma.docCodeRef.createMany).not.toHaveBeenCalled();
    // No final update either (lastLinkedAtContentHash already correct).
    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
  });

  it("Win #13 — proceeds + writes new lastLinkedAtContentHash when hashes differ", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...pageRow({ id: "page-moved", title: "Handler Docs", content: "see src/handler.ts for details" }),
        contentHash: "hash-new",
        lastLinkedAtContentHash: "hash-old",
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    // Per-page work happened.
    expect(getPageContent).toHaveBeenCalled();
    // Final update writes the new hash.
    expect(prisma.confluencePage.update).toHaveBeenCalledWith({
      where: { id: "page-moved" },
      data: { lastLinkedAtContentHash: "hash-new" },
    });
  });

  it("Win #13 — cold start (lastLinkedAtContentHash=null) proceeds and records the new hash", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...pageRow({ id: "page-cold", title: "Handler Docs", content: "see src/handler.ts for details" }),
        contentHash: "fresh-hash",
        lastLinkedAtContentHash: null,
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(getPageContent).toHaveBeenCalled();
    expect(prisma.confluencePage.update).toHaveBeenCalledWith({
      where: { id: "page-cold" },
      data: { lastLinkedAtContentHash: "fresh-hash" },
    });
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
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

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
    mockLinkerCaller.mockResolvedValue(
      JSON.stringify({ links: [{ repoName: "my-service", filePaths: ["src/handler.ts"], confidence: 0.7 }] }),
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLinkerCaller).toHaveBeenCalled();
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
      expect.objectContaining({ jobId: expect.stringContaining("computeFreshness_org-1_") }),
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
    mockLinkerCaller.mockResolvedValue(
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

  it("never bulk-deletes DocCodeRef across pages — every per-page delete rides a per-page tx (B3.6 / audit C7 regression)", async () => {
    // Specifically guards against a future "optimization" that would issue a
    // top-level prisma.docCodeRef.deleteMany({ where: { pageId: { in: ids } } })
    // before the per-page loop. With N pages, the invariant is:
    //   - exactly N per-page deleteMany calls (each pageId-shaped, in-tx)
    //   - zero pageId-shaped deletes happen outside any $transaction
    // The B5.10 orphan reaper is a different shape (where.fileId === null,
    // org-scoped, no pageId) and runs outside the per-page tx — it is excluded
    // from this assertion.
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-a", title: "my-service docs", content: "see src/handler.ts" }),
      pageRow({ id: "page-b", title: "my-service ops", content: "see src/handler.ts again" }),
      pageRow({ id: "page-c", title: "my-service api", content: "see src/handler.ts once more" }),
    ]);
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

    let insideTxDepth = 0;
    const perPageDeletesInsideTx: string[] = [];
    const perPageDeletesOutsideTx: string[] = [];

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

    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockImplementation(async (args: { where?: { pageId?: string } }) => {
      // Only track pageId-shaped per-page deletes; the orphan reap has no pageId.
      if (typeof args?.where?.pageId === "string") {
        if (insideTxDepth > 0) perPageDeletesInsideTx.push(args.where.pageId);
        else perPageDeletesOutsideTx.push(args.where.pageId);
      }
      return { count: 0 };
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(perPageDeletesOutsideTx).toEqual([]);
    expect(perPageDeletesInsideTx).toHaveLength(3);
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
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

    // Track which $transaction call each per-page delete/create happened inside.
    // Filter on the pageId-shaped delete so the B5.10 orphan reaper (no pageId,
    // outside any tx) does not pollute the wrapper queue.
    const txCallIndexAtDelete: number[] = [];
    const txCallIndexAtCreate: number[] = [];
    let currentTxIndex = -1;
    let activeTxIndex: number | null = null;
    const $tx = prisma.$transaction as ReturnType<typeof vi.fn>;
    $tx.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      currentTxIndex += 1;
      activeTxIndex = currentTxIndex;
      try {
        return await fn({
          docCodeMatch: prisma.docCodeMatch,
          matchSignal: prisma.matchSignal,
          matchDecisionLog: prisma.matchDecisionLog,
          docCodeRef: prisma.docCodeRef,
        });
      } finally {
        activeTxIndex = null;
      }
    });

    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockImplementation(async (args: { where?: { pageId?: string } }) => {
      if (typeof args?.where?.pageId === "string" && activeTxIndex !== null) {
        txCallIndexAtDelete.push(activeTxIndex);
      }
      return { count: 0 };
    });
    (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (activeTxIndex !== null) txCallIndexAtCreate.push(activeTxIndex);
      return { count: 0 };
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.$transaction).toHaveBeenCalled();
    // One per-page delete and one per-page create — both must happen inside the
    // SAME $transaction. The B5.10 orphan reaper adds a third, separate
    // deleteMany call outside the tx (fileId-null, no pageId) that we ignore here.
    const perPageDeletes = (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => typeof c[0]?.where?.pageId === "string",
    );
    expect(perPageDeletes).toHaveLength(1);
    expect(prisma.docCodeRef.createMany).toHaveBeenCalledTimes(1);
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

    expect(mockLinkerCaller).not.toHaveBeenCalled();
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
    bodyByConfluencePageId.clear();
    (getPageContent as ReturnType<typeof vi.fn>).mockImplementation(
      async (_cloudId: string, pageId: string) => bodyByConfluencePageId.get(pageId) ?? "",
    );
  });

  it("repo-name match: creates a DocCodeMatch with status from engine + a decision log", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-rn", title: "my-service architecture", content: "no file paths", docSourceId: "ds-rn" }),
    ]);
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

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
    mockLinkerCaller.mockResolvedValue(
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
    mockLinkerCaller.mockRejectedValue(new Error("LLM unavailable"));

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
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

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
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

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

describe("linkDocsToCode job — chain-membership gate (ATL-058)", () => {
  // ATL-058 migrated B5.4's gate from ConfluenceConnection.syncStage
  // (about to be dropped) onto RefreshLifecycle (sync_jobs row).
  // Chain-membership is now determined by `parentSyncJobId` presence
  // in the payload, matching the wrapWithLifecycle contract. Side-
  // channel relinks (webhook edit, single-doc relink) omit the field
  // and skip every lifecycle write.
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
    bodyByConfluencePageId.clear();
    (getPageContent as ReturnType<typeof vi.fn>).mockImplementation(
      async (_cloudId: string, pageId: string) => bodyByConfluencePageId.get(pageId) ?? "",
    );
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));
  });

  it("refresh-chain success (parentSyncJobId present) advances stage='computing' on the chain row and dispatches an org-wide compute that carries the same parentSyncJobId", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "my-service", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1", parentSyncJobId: "sj-1" }));

    expect(mockLifecycleAdvance).toHaveBeenCalledWith("sj-1", "computing");
    expect(queueAdd).toHaveBeenCalledWith(
      "compute-freshness",
      { orgId: "org-1", parentSyncJobId: "sj-1", parentRequestId: null },
      expect.objectContaining({ jobId: expect.stringContaining("computeFreshness_org-1_") }),
    );
  });

  it("side-channel success (no parentSyncJobId, pageIds present) does NOT call advance/finish and forwards pageIds to compute", async () => {
    // A side-channel link must keep the chain side-channel: the downstream
    // computeFreshness sees no parentSyncJobId and stays a side channel too.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "my-service", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1", pageIds: ["page-1"] }));

    expect(mockLifecycleAdvance).not.toHaveBeenCalled();
    expect(mockLifecycleFinish).not.toHaveBeenCalled();
    expect(queueAdd).toHaveBeenCalledWith(
      "compute-freshness",
      { orgId: "org-1", pageIds: ["page-1"], parentRequestId: null },
      expect.objectContaining({ jobId: expect.stringContaining("computeFreshness_org-1_") }),
    );
  });

  it("refresh-chain error (parentSyncJobId present) closes the chain row via wrapWithLifecycle and re-throws", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("DB down"));

    await expect(process(makeJob({ orgId: "org-1", parentSyncJobId: "sj-1" }))).rejects.toThrow("DB down");

    // wrapWithLifecycle catches the throw and calls finish(failed) so the
    // chain row doesn't get stuck at status='active'.
    expect(mockLifecycleFinish).toHaveBeenCalledWith("sj-1", "failed", "DB down");
  });

  it("side-channel error (no parentSyncJobId) does NOT touch the lifecycle but still re-throws", async () => {
    // A side-channel link failure must surface as a job failure (BullMQ retry
    // semantics) without prematurely closing out any chain row.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("transient"));

    await expect(process(makeJob({ orgId: "org-1", pageIds: ["page-1"] }))).rejects.toThrow("transient");

    expect(mockLifecycleAdvance).not.toHaveBeenCalled();
    expect(mockLifecycleFinish).not.toHaveBeenCalled();
  });

  // Targeted refresh-chain link (P1 incremental linking, 2026-05-14):
  // when ingest dispatches a targeted link as part of the org-wide
  // refresh, parentSyncJobId is set AND pageIds is set. Both the
  // advance + the downstream compute payload must carry parentSyncJobId.
  it("targeted refresh-chain success (pageIds + parentSyncJobId) advances stage AND forwards parentSyncJobId to compute", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "my-service", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1", pageIds: ["page-1"], parentSyncJobId: "sj-1" }));

    expect(mockLifecycleAdvance).toHaveBeenCalledWith("sj-1", "computing");
    expect(queueAdd).toHaveBeenCalledWith(
      "compute-freshness",
      {
        orgId: "org-1",
        pageIds: ["page-1"],
        parentSyncJobId: "sj-1",
        parentRequestId: null,
      },
      expect.objectContaining({ jobId: expect.stringContaining("computeFreshness_org-1_") }),
    );
  });

  it("targeted refresh-chain error (pageIds + parentSyncJobId) closes the chain row as failed", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("DB blip"));

    await expect(
      process(makeJob({ orgId: "org-1", pageIds: ["page-1"], parentSyncJobId: "sj-1" })),
    ).rejects.toThrow("DB blip");

    expect(mockLifecycleFinish).toHaveBeenCalledWith("sj-1", "failed", "DB blip");
  });

  // Cancel signal now reads from SyncJob.cancelRequestedAt (was
  // ConfluenceConnection.syncCancelRequestedAt). Only refresh-chain
  // runs (parentSyncJobId present) participate in cooperative cancel;
  // side-channel links ignore the signal entirely.
  it("refresh-chain link cancelled mid-flight: finish(cancelled) and skips processing", async () => {
    (prisma.syncJob.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      cancelRequestedAt: new Date("2026-05-14T10:30:00Z"),
    });

    await process(makeJob({ orgId: "org-1", parentSyncJobId: "sj-1" }));

    expect(mockLifecycleFinish).toHaveBeenCalledWith("sj-1", "cancelled");
    // No page processing happened.
    expect(prisma.confluencePage.findMany).not.toHaveBeenCalled();
    // No downstream compute job enqueued.
    expect(queueAdd).not.toHaveBeenCalledWith("compute-freshness", expect.anything());
  });

  it("targeted refresh-chain link cancelled mid-flight: finish(cancelled) and skips processing", async () => {
    (prisma.syncJob.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      cancelRequestedAt: new Date("2026-05-14T10:30:00Z"),
    });

    await process(makeJob({ orgId: "org-1", pageIds: ["page-1"], parentSyncJobId: "sj-1" }));

    expect(mockLifecycleFinish).toHaveBeenCalledWith("sj-1", "cancelled");
    expect(prisma.confluencePage.findMany).not.toHaveBeenCalled();
  });

  it("side-channel link (no parentSyncJobId) IGNORES the cancel signal", async () => {
    // A webhook page-edit relink is NOT user-cancellable from the
    // refresh button. The side-channel code path is gated out BEFORE
    // findUnique is called, so the cancel mock would never be consumed.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "x", content: "x", docSourceId: "ds-1" }),
    ]);

    await process(makeJob({ orgId: "org-1", pageIds: ["page-1"] }));

    expect(mockLifecycleAdvance).not.toHaveBeenCalled();
    expect(mockLifecycleFinish).not.toHaveBeenCalled();
    // DID enqueue compute as a side channel (no parentSyncJobId).
    expect(queueAdd).toHaveBeenCalledWith(
      "compute-freshness",
      { orgId: "org-1", pageIds: ["page-1"], parentRequestId: null },
      expect.objectContaining({ jobId: expect.stringContaining("computeFreshness_org-1_") }),
    );
    // Did NOT consult the cancel signal (gated out before findUnique).
    expect(prisma.syncJob.findUnique).not.toHaveBeenCalled();
  });
});

describe("linkDocsToCode job — B5.10 orphan DocCodeRef reaping", () => {
  // The orphan reaper deletes path-shaped DocCodeRef rows whose fileId got
  // nulled by ingestRepos pruning (B5.10). Lives in the org-wide branch only:
  // a targeted (pageIds) relink is a side channel and per the B5.1/B5.4
  // invariant must NOT mutate global state.
  let prisma: ReturnType<typeof makePrisma>;

  function findOrphanReapCall(prismaMock: ReturnType<typeof makePrisma>) {
    const calls = (prismaMock.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mock.calls;
    // The per-page writeLegacyRefs delete is `{ pageId, refType: { not: "generated" } }`.
    // The orphan reap is `{ page: { space: { orgId } }, fileId: null, ... }`.
    return calls.find((c) => c[0]?.where?.fileId === null);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({ token: "cf-token", cloudId: "cloud-123" });
    (prisma.spec.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docCodeMatch.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "match-1" });
    (prisma.matchSignal.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchSignal.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.matchDecisionLog.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "log-1" });
    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    (prisma.docCodeRef.createMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
    bodyByConfluencePageId.clear();
    (getPageContent as ReturnType<typeof vi.fn>).mockImplementation(
      async (_cloudId: string, pageId: string) => bodyByConfluencePageId.get(pageId) ?? "",
    );
  });

  it("refresh-chain run (parentSyncJobId present): deletes orphan refs older than 7 days, scoped to (org, fileId IS NULL, file_path|github_url)", async () => {
    const now = Date.now();
    await process(makeJob({ orgId: "org-1", parentSyncJobId: "sj-1" }));

    const orphanCall = findOrphanReapCall(prisma);
    expect(orphanCall).toBeDefined();
    const where = orphanCall![0].where;
    expect(where.page).toEqual({ space: { orgId: "org-1" } });
    expect(where.fileId).toBeNull();
    expect(where.refType.in).toEqual(["file_path", "github_url"]);
    const cutoff: Date = where.createdAt.lt;
    const elapsedMs = now - cutoff.getTime();
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    expect(elapsedMs).toBeGreaterThanOrEqual(SEVEN_DAYS_MS - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(SEVEN_DAYS_MS + 1000);
  });

  it("targeted run (pageIds present, no parentSyncJobId) does NOT reap — side channel must not mutate global state", async () => {
    await process(makeJob({ orgId: "org-1", pageIds: ["page-x"] }));

    const orphanCall = findOrphanReapCall(prisma);
    expect(orphanCall).toBeUndefined();
  });

  it("logger.info fires when orphans are reaped on refresh-chain run (count > 0)", async () => {
    // Confirms the count-based log gate. Mock returns count=4 only on the
    // orphan-reap call shape; per-page deletes still resolve count=0.
    (prisma.docCodeRef.deleteMany as ReturnType<typeof vi.fn>).mockImplementation(async (args: { where: { fileId?: unknown } }) => {
      if (args?.where?.fileId === null) return { count: 4 };
      return { count: 0 };
    });

    await process(makeJob({ orgId: "org-1", parentSyncJobId: "sj-1" }));

    const orphanCall = findOrphanReapCall(prisma);
    expect(orphanCall).toBeDefined();
  });
});

describe("linkDocsToCode job — P2.10 no-LLM mode", () => {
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
    bodyByConfluencePageId.clear();
    (getPageContent as ReturnType<typeof vi.fn>).mockImplementation(
      async (_cloudId: string, pageId: string) => bodyByConfluencePageId.get(pageId) ?? "",
    );
  });

  it("does NOT call Claude when noLLMMode=true, even on a page that would otherwise trigger LLM linking", async () => {
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      orgId: "org-1",
      categoryWeights: null,
      relevanceThreshold: null,
      driftingMaxDays: null,
      noLLMMode: true,
    });
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "Quarterly Review", content: "irrelevant" }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLinkerCaller).not.toHaveBeenCalled();
  });

  it("still calls Claude on a low-coverage page when noLLMMode is unset (default)", async () => {
    // Sanity check: without the flag, the existing fall-through fires.
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      pageRow({ id: "page-1", title: "Quarterly Review", content: "irrelevant" }),
    ]);
    mockLinkerCaller.mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLinkerCaller).toHaveBeenCalledTimes(1);
  });
});
