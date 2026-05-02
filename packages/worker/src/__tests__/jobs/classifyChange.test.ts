import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  changedFileSignal: {
    upsert: vi.fn().mockResolvedValue({ id: "sig-1" }),
  },
  repoChangeEvent: {
    findUnique: vi.fn().mockResolvedValue({
      id: "evt-1",
      repoId: "repo-1",
      parentSha: "before-sha",
      commitSha: "after-sha",
    }),
  },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "queued-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { classifyChange } from "../../jobs/classifyChange.js";
import type { Job } from "bullmq";
import type { ClassifyChangePayload } from "@antatlas/shared";

function makeJob(data: ClassifyChangePayload): Job<ClassifyChangePayload> {
  return { id: "job-1", data } as unknown as Job<ClassifyChangePayload>;
}

describe("classifyChange (P1.2c / P1.3b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Re-establish the default event-found behavior after clearAllMocks
    mockPrisma.repoChangeEvent.findUnique.mockResolvedValue({
      id: "evt-1",
      repoId: "repo-1",
      parentSha: "before-sha",
      commitSha: "after-sha",
    });
  });

  it("upserts one ChangedFileSignal per path with correct category + weight", async () => {
    const result = await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [
          { path: "src/payments.test.ts", changeKind: "added" },
          { path: "schema.prisma", changeKind: "modified" },
        ],
      }),
    );

    expect(result.upserted).toBe(2);
    expect(mockPrisma.changedFileSignal.upsert).toHaveBeenCalledTimes(2);

    const calls = mockPrisma.changedFileSignal.upsert.mock.calls.map((c) => c[0]);
    expect(calls[0]!.create).toMatchObject({
      filePath: "src/payments.test.ts",
      category: "test",
      weight: 0.1,
    });
    expect(calls[1]!.create).toMatchObject({
      filePath: "schema.prisma",
      category: "schema",
      weight: 0.9,
    });
  });

  it("targets the unique key (eventId, filePath) for idempotent upsert", async () => {
    await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [{ path: "src/index.ts", changeKind: "modified" }],
      }),
    );

    const call = mockPrisma.changedFileSignal.upsert.mock.calls[0]![0];
    expect(call.where).toEqual({
      eventId_filePath: { eventId: "evt-1", filePath: "src/index.ts" },
    });
    expect(call.update).toEqual({});
  });

  it("falls back to category=other for unrecognized paths (weight 0.5)", async () => {
    await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [{ path: "src/lib/random.ts", changeKind: "modified" }],
      }),
    );

    const call = mockPrisma.changedFileSignal.upsert.mock.calls[0]![0];
    expect(call.create.category).toBe("other");
    expect(call.create.weight).toBe(0.5);
  });

  it("handles empty paths list as a no-op", async () => {
    const result = await classifyChange(
      makeJob({ orgId: "org-1", eventId: "evt-1", paths: [] }),
    );

    expect(result).toEqual({ upserted: 0, specDiffEnqueued: 0, docDiffEnqueued: 0 });
    expect(mockPrisma.changedFileSignal.upsert).not.toHaveBeenCalled();
  });

  it("enqueues extractSpecDiff for api-category spec paths with both SHAs (P1.3b)", async () => {
    const result = await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [
          { path: "openapi.yaml", changeKind: "modified" },
          { path: "src/normal.ts", changeKind: "modified" },
        ],
      }),
    );

    expect(result.specDiffEnqueued).toBe(1);
    const specDiffCalls = mockQueueAdd.mock.calls.filter(
      (c) => c[0] === "extract-spec-diff",
    );
    expect(specDiffCalls).toHaveLength(1);
    expect(specDiffCalls[0]![1]).toMatchObject({
      orgId: "org-1",
      repoId: "repo-1",
      eventId: "evt-1",
      specPath: "openapi.yaml",
      beforeSha: "before-sha",
      afterSha: "after-sha",
    });
  });

  it("does not enqueue extractSpecDiff when parentSha is null (branch creation)", async () => {
    mockPrisma.repoChangeEvent.findUnique.mockResolvedValue({
      id: "evt-1",
      repoId: "repo-1",
      parentSha: null,
      commitSha: "after-sha",
    });

    const result = await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [{ path: "openapi.yaml", changeKind: "added" }],
      }),
    );

    expect(result.specDiffEnqueued).toBe(0);
    expect(mockQueueAdd.mock.calls.filter((c) => c[0] === "extract-spec-diff")).toHaveLength(0);
  });

  it("does not enqueue extractSpecDiff for non-spec api paths (e.g. routes/)", async () => {
    await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [{ path: "routes/orders.ts", changeKind: "modified" }],
      }),
    );

    expect(mockQueueAdd.mock.calls.filter((c) => c[0] === "extract-spec-diff")).toHaveLength(0);
  });

  // P2.3 — doc-in-repo diff dispatch
  it("enqueues extractDocInRepoDiff for doc-category paths (README + docs/**)", async () => {
    const result = await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [
          { path: "README.md", changeKind: "modified" },
          { path: "docs/architecture.md", changeKind: "added" },
          { path: "src/handler.ts", changeKind: "modified" }, // not a doc → no enqueue
        ],
      }),
    );

    expect(result.docDiffEnqueued).toBe(2);
    const docCalls = mockQueueAdd.mock.calls.filter((c) => c[0] === "extract-doc-in-repo-diff");
    expect(docCalls).toHaveLength(2);
    expect(docCalls[0]![1]).toMatchObject({
      orgId: "org-1",
      repoId: "repo-1",
      eventId: "evt-1",
      filePath: "README.md",
      beforeSha: "before-sha",
      afterSha: "after-sha",
      changeKind: "modified",
    });
    expect(docCalls[1]![1]).toMatchObject({
      filePath: "docs/architecture.md",
      changeKind: "added",
    });
  });

  it("still enqueues extractDocInRepoDiff for added docs even when parentSha is null", async () => {
    // Doc-in-repo diff handles new files by treating before as empty —
    // it must run even on branch-creation pushes. Different from the
    // spec-diff gate which requires a parent SHA.
    mockPrisma.repoChangeEvent.findUnique.mockResolvedValue({
      id: "evt-1",
      repoId: "repo-1",
      parentSha: null,
      commitSha: "after-sha",
    });

    const result = await classifyChange(
      makeJob({
        orgId: "org-1",
        eventId: "evt-1",
        paths: [{ path: "README.md", changeKind: "added" }],
      }),
    );

    expect(result.docDiffEnqueued).toBe(1);
  });
});
