import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repoChangeEvent: {
      upsert: vi.fn().mockImplementation(({ create }: { create: { commitSha: string } }) =>
        Promise.resolve({ id: `evt-${create.commitSha}` }),
      ),
    },
    // K2 — processPushEvent now bumps File.lastCommitDate for touched paths
    // so downstream legacy-fallback consumers see the new commit metadata.
    file: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      // S1.3 — push event now resolves affected pages via affectedPagesForCommit.
      // Default: no matching File rows (empty array) so the freshness
      // recompute is skipped in baseline tests. Specific tests override.
      findMany: vi.fn().mockResolvedValue([]),
    },
    // S1.3 — affectedPagesForCommit traverses File → DocCodeRef → page.
    docCodeRef: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "queued-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { processPushEvent } from "../../jobs/processPushEvent.js";
import type { Job } from "bullmq";
import type { ProcessPushEventPayload } from "@antatlas/shared";

function getMockPrisma() {
  return new (PrismaClient as unknown as new () => {
    repoChangeEvent: { upsert: ReturnType<typeof vi.fn> };
    file: {
      updateMany: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
    };
    docCodeRef: { findMany: ReturnType<typeof vi.fn> };
  })();
}

function makeJob(
  data: ProcessPushEventPayload,
  jobId: string = "job-1",
): Job<ProcessPushEventPayload> {
  return { id: jobId, data } as unknown as Job<ProcessPushEventPayload>;
}

const BASE: Omit<ProcessPushEventPayload, "commits"> = {
  orgId: "org-1",
  repoId: "repo-1",
  ref: "refs/heads/main",
  beforeSha: "before123",
  afterSha: "after999",
};

describe("processPushEvent (P1.2b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("upserts one RepoChangeEvent per commit with source=push", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: null,
          commitHeadline: null,
          addedPaths: ["src/a.ts"],
          removedPaths: [],
          modifiedPaths: [],
        },
        {
          sha: "c2",
          parentSha: "c1",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:05:00Z",
          commitKind: null,
          commitHeadline: null,
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: ["src/b.ts"],
        },
      ],
    });

    const result = await processPushEvent(job);

    expect(result).toEqual({ processed: 2, skipped: 0, classifyEnqueued: 2, freshnessEnqueued: 0 });
    expect(prisma.repoChangeEvent.upsert).toHaveBeenCalledTimes(2);

    const firstCall = prisma.repoChangeEvent.upsert.mock.calls[0]![0];
    expect(firstCall.where).toEqual({
      orgId_repoId_commitSha: { orgId: "org-1", repoId: "repo-1", commitSha: "c1" },
    });
    expect(firstCall.create).toMatchObject({
      orgId: "org-1",
      repoId: "repo-1",
      commitSha: "c1",
      ref: "refs/heads/main",
      parentSha: "before123",
      authorLogin: "alice",
      source: "push",
      prNumber: null,
    });
    expect(firstCall.create.authoredAt).toBeInstanceOf(Date);

    const secondCall = prisma.repoChangeEvent.upsert.mock.calls[1]![0];
    expect(secondCall.create.parentSha).toBe("c1");
  });

  it("upsert is no-op on conflict (idempotent — empty update payload)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: null,
          authorLogin: null,
          authoredAt: "2026-05-01T12:00:00Z",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    const call = prisma.repoChangeEvent.upsert.mock.calls[0]![0];
    // The whole point of the contract: do nothing on retry.
    expect(call.update).toEqual({});
  });

  it("preserves null authorLogin when GitHub didn't link the commit author", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: null,
          authorLogin: null,
          authoredAt: "2026-05-01T12:00:00Z",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    expect(prisma.repoChangeEvent.upsert.mock.calls[0]![0].create.authorLogin).toBeNull();
  });

  it("preserves null parentSha (branch creation case)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      beforeSha: null,
      commits: [
        {
          sha: "c1",
          parentSha: null,
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    expect(prisma.repoChangeEvent.upsert.mock.calls[0]![0].create.parentSha).toBeNull();
  });

  it("skips commits with unparseable timestamps and counts them in `skipped`", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: null,
          authorLogin: "alice",
          authoredAt: "not-a-date",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
        {
          sha: "c2",
          parentSha: "c1",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    const result = await processPushEvent(job);
    expect(result).toEqual({ processed: 1, skipped: 1, classifyEnqueued: 0, freshnessEnqueued: 0 });
    expect(prisma.repoChangeEvent.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.repoChangeEvent.upsert.mock.calls[0]![0].create.commitSha).toBe("c2");
  });

  it("processes empty commits list as a no-op", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({ ...BASE, commits: [] });

    const result = await processPushEvent(job);

    expect(result).toEqual({ processed: 0, skipped: 0, classifyEnqueued: 0, freshnessEnqueued: 0 });
    expect(prisma.repoChangeEvent.upsert).not.toHaveBeenCalled();
  });

  it("enqueues classifyChange per commit with the right paths payload (P1.2c wiring)", async () => {
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          addedPaths: ["routes/foo.ts", "openapi.yaml"],
          removedPaths: ["src/legacy.ts"],
          modifiedPaths: ["schema.prisma"],
        },
        {
          sha: "c2",
          parentSha: "c1",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:05:00Z",
          // commit with no path changes (e.g. empty commit) — must NOT enqueue
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    const result = await processPushEvent(job);
    expect(result).toEqual({ processed: 2, skipped: 0, classifyEnqueued: 1, freshnessEnqueued: 0 });

    // Only one classifyChange enqueue (commit c2 had no paths, skipped)
    const classifyCalls = mockQueueAdd.mock.calls.filter((c) => c[0] === "classify-change");
    expect(classifyCalls).toHaveLength(1);

    const payload = classifyCalls[0]![1] as {
      orgId: string;
      eventId: string;
      paths: Array<{ path: string; changeKind: string }>;
    };
    expect(payload.orgId).toBe("org-1");
    // Mock returns id=`evt-${commitSha}` so we know which event we're targeting
    expect(payload.eventId).toBe("evt-c1");
    expect(payload.paths).toEqual([
      { path: "routes/foo.ts", changeKind: "added" },
      { path: "openapi.yaml", changeKind: "added" },
      { path: "src/legacy.ts", changeKind: "removed" },
      { path: "schema.prisma", changeKind: "modified" },
    ]);
  });

  it("does not enqueue classifyChange when timestamp is unparseable (commit was skipped)", async () => {
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: null,
          authorLogin: null,
          authoredAt: "garbage",
          addedPaths: ["src/a.ts"],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    expect(mockQueueAdd.mock.calls.filter((c) => c[0] === "classify-change")).toHaveLength(0);
  });

  // P2.8 — RepoChangeEvent.commitKind is persisted from the trimmed
  // PushCommit.commitKind field (parsed at the route boundary).
  it("persists commitKind from each PushCommit on the RepoChangeEvent row (P2.8)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1", parentSha: null, authorLogin: null,
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: "feat",
          commitHeadline: null,
          addedPaths: ["src/a.ts"], removedPaths: [], modifiedPaths: [],
        },
        {
          sha: "c2", parentSha: "c1", authorLogin: null,
          authoredAt: "2026-05-01T12:01:00Z",
          commitKind: "refactor",
          commitHeadline: null,
          addedPaths: [], removedPaths: [], modifiedPaths: ["src/b.ts"],
        },
        {
          sha: "c3", parentSha: "c2", authorLogin: null,
          authoredAt: "2026-05-01T12:02:00Z",
          commitKind: null,                                  // unparseable / missing
          commitHeadline: null,
          addedPaths: [], removedPaths: [], modifiedPaths: ["src/c.ts"],
        },
      ],
    });

    await processPushEvent(job);

    const calls = prisma.repoChangeEvent.upsert.mock.calls.map((c) => c[0]);
    expect(calls.map((c) => ({ sha: c.create.commitSha, kind: c.create.commitKind }))).toEqual([
      { sha: "c1", kind: "feat" },
      { sha: "c2", kind: "refactor" },
      { sha: "c3", kind: null },
    ]);
  });

  // S1.1 — RepoChangeEvent.commitHeadline is persisted from PushCommit.commitHeadline
  // (extracted at the route boundary via truncateCommitHeadline). The worker is a
  // pass-through; the headline is the writer-side input for the freshness LLM summary.
  it("persists commitHeadline from each PushCommit on the RepoChangeEvent row (S1.1)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1", parentSha: null, authorLogin: null,
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: "feat",
          commitHeadline: "feat: add /widgets endpoint",
          addedPaths: ["src/a.ts"], removedPaths: [], modifiedPaths: [],
        },
        {
          sha: "c2", parentSha: "c1", authorLogin: null,
          authoredAt: "2026-05-01T12:01:00Z",
          commitKind: null,
          commitHeadline: null,                              // missing message
          addedPaths: [], removedPaths: [], modifiedPaths: ["src/b.ts"],
        },
      ],
    });

    await processPushEvent(job);

    const calls = prisma.repoChangeEvent.upsert.mock.calls.map((c) => c[0]);
    expect(
      calls.map((c) => ({ sha: c.create.commitSha, headline: c.create.commitHeadline })),
    ).toEqual([
      { sha: "c1", headline: "feat: add /widgets endpoint" },
      { sha: "c2", headline: null },
    ]);
  });

  // K2 — bumps File.lastCommitDate for every added/modified path so the
  // legacy compute path (and other downstream readers) reflect new pushes
  // without waiting for nightly sync.
  it("K2 — bumps File.lastCommitDate for added + modified paths with race guard", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-13T14:59:13Z",
          commitKind: "feat",
          commitHeadline: "feat: add ping",
          addedPaths: ["routes/testRouter.js"],
          removedPaths: [],
          modifiedPaths: ["routes/index.js"],
        },
      ],
    });

    await processPushEvent(job);

    expect(prisma.file.updateMany).toHaveBeenCalledTimes(1);
    const call = prisma.file.updateMany.mock.calls[0]![0];
    // Targets the right repo and the union of added + modified paths.
    expect(call.where.repoId).toBe("repo-1");
    expect(call.where.path.in).toEqual([
      "routes/testRouter.js",
      "routes/index.js",
    ]);
    // Race guard: only update rows whose lastCommitDate is null or older
    // than this commit's authoredAt.
    expect(call.where.OR).toEqual([
      { lastCommitDate: null },
      { lastCommitDate: { lt: new Date("2026-05-13T14:59:13Z") } },
    ]);
    // Update payload: metadata only — no body, no content.
    expect(call.data).toEqual({
      lastCommitDate: new Date("2026-05-13T14:59:13Z"),
      lastCommitSha: "c1",
      lastCommitAuthor: "alice",
    });
  });

  it("K2 — does NOT touch File rows for `removed` paths (those drop via ingest reconcile)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c-rm",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-13T14:59:13Z",
          commitKind: null,
          commitHeadline: "chore: drop legacy",
          addedPaths: [],
          removedPaths: ["routes/old.js"],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    // Removed-only commits still enqueue classifyChange (paths.length > 0)
    // but should NOT call file.updateMany since touchedPaths is empty.
    expect(prisma.file.updateMany).not.toHaveBeenCalled();
  });

  it("K2 — skips file.updateMany entirely when commit has no paths at all (e.g. merge commit)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c-merge",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-13T14:59:13Z",
          commitKind: null,
          commitHeadline: "Merge",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    await processPushEvent(job);

    expect(prisma.file.updateMany).not.toHaveBeenCalled();
  });

  it("K2 — handles null authorLogin defensively (writes null, doesn't crash)", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: null,
          authoredAt: "2026-05-13T14:59:13Z",
          commitKind: null,
          commitHeadline: "chore: x",
          addedPaths: [],
          removedPaths: [],
          modifiedPaths: ["a.ts"],
        },
      ],
    });

    await processPushEvent(job);

    const call = prisma.file.updateMany.mock.calls[0]![0];
    expect(call.data.lastCommitAuthor).toBeNull();
  });

  // S1.3 — push events trigger targeted COMPUTE_FRESHNESS for the
  // pages whose linked code just changed. Without this, a stale page
  // could sit at "Fresh" indefinitely after a breaking commit lands
  // (PR-merge-only freshness recompute, see processWebhook.ts).
  it("enqueues COMPUTE_FRESHNESS targeted at affected pages when changed paths link to docs", async () => {
    const prisma = getMockPrisma();
    // Two files in the DB that match the changed paths.
    prisma.file.findMany.mockResolvedValueOnce([{ id: "file-1" }, { id: "file-2" }]);
    // Both linked to the same Confluence page → deduped to 1 page id.
    prisma.docCodeRef.findMany.mockResolvedValueOnce([
      { pageId: "page-A" },
      { pageId: "page-A" },
      { pageId: "page-B" },
    ]);

    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: null,
          commitHeadline: null,
          addedPaths: ["src/handler.go"],
          removedPaths: [],
          modifiedPaths: ["src/router.go"],
        },
      ],
    });

    const result = await processPushEvent(job);

    expect(result.freshnessEnqueued).toBe(2);
    // The freshness queue is the SECOND queue.add call (the FIRST is
    // CLASSIFY_CHANGE for the commit). Find the freshness one by
    // payload shape.
    const freshnessCall = mockQueueAdd.mock.calls.find(
      (c) => c[0] === "compute-freshness",
    );
    expect(freshnessCall).toBeDefined();
    expect(freshnessCall![1]).toEqual({
      orgId: "org-1",
      pageIds: expect.arrayContaining(["page-A", "page-B"]),
      parentRequestId: null,
    });
  });

  it("does NOT enqueue COMPUTE_FRESHNESS when no changed paths link to docs", async () => {
    // Default mock returns empty arrays for file.findMany / docCodeRef.findMany.
    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: null,
          commitHeadline: null,
          addedPaths: ["unrelated/file.md"],
          removedPaths: [],
          modifiedPaths: [],
        },
      ],
    });

    const result = await processPushEvent(job);

    expect(result.freshnessEnqueued).toBe(0);
    const freshnessCall = mockQueueAdd.mock.calls.find(
      (c) => c[0] === "compute-freshness",
    );
    expect(freshnessCall).toBeUndefined();
  });

  it("excludes removedPaths from the affected-pages lookup (a removed file can't reference a doc)", async () => {
    const prisma = getMockPrisma();
    prisma.file.findMany.mockResolvedValue([]);

    const job = makeJob({
      ...BASE,
      commits: [
        {
          sha: "c1",
          parentSha: "before123",
          authorLogin: "alice",
          authoredAt: "2026-05-01T12:00:00Z",
          commitKind: null,
          commitHeadline: null,
          addedPaths: ["src/new.ts"],
          removedPaths: ["src/old.ts"],
          modifiedPaths: ["src/changed.ts"],
        },
      ],
    });

    await processPushEvent(job);

    // The query that resolves File rows uses `path: { in: [...] }`.
    // Assert the in-list excludes `src/old.ts`.
    const fileCall = prisma.file.findMany.mock.calls[0]![0];
    expect(fileCall.where.path.in).toEqual(expect.arrayContaining(["src/new.ts", "src/changed.ts"]));
    expect(fileCall.where.path.in).not.toContain("src/old.ts");
  });
});
