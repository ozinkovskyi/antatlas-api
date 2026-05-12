import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repoChangeEvent: {
      upsert: vi.fn().mockImplementation(({ create }: { create: { commitSha: string } }) =>
        Promise.resolve({ id: `evt-${create.commitSha}` }),
      ),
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

    expect(result).toEqual({ processed: 2, skipped: 0, classifyEnqueued: 2 });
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
    expect(result).toEqual({ processed: 1, skipped: 1, classifyEnqueued: 0 });
    expect(prisma.repoChangeEvent.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.repoChangeEvent.upsert.mock.calls[0]![0].create.commitSha).toBe("c2");
  });

  it("processes empty commits list as a no-op", async () => {
    const prisma = getMockPrisma();
    const job = makeJob({ ...BASE, commits: [] });

    const result = await processPushEvent(job);

    expect(result).toEqual({ processed: 0, skipped: 0, classifyEnqueued: 0 });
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
    expect(result).toEqual({ processed: 2, skipped: 0, classifyEnqueued: 1 });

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
});
