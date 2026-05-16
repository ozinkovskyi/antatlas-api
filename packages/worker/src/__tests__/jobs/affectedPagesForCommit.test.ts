import { describe, it, expect, vi } from "vitest";
import { affectedPagesForCommit } from "../../jobs/affectedPagesForCommit.js";

// S1.3 — focused unit tests for the helper. The integration coverage
// (push event → freshness recompute) lives in processPushEvent.test.ts;
// these tests pin the join logic and edge cases so a future regression
// surfaces here first.

function makeMockPrisma(
  fileFindManyResult: Array<{ id: string }>,
  docCodeRefFindManyResult: Array<{ pageId: string }>,
) {
  return {
    file: { findMany: vi.fn().mockResolvedValue(fileFindManyResult) },
    docCodeRef: { findMany: vi.fn().mockResolvedValue(docCodeRefFindManyResult) },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("affectedPagesForCommit (S1.3)", () => {
  it("returns empty array when changedPaths is empty (no DB call wasted)", async () => {
    const prisma = makeMockPrisma([], []);
    const result = await affectedPagesForCommit({
      prisma,
      repoId: "repo-1",
      changedPaths: [],
    });
    expect(result).toEqual([]);
    expect(prisma.file.findMany).not.toHaveBeenCalled();
    expect(prisma.docCodeRef.findMany).not.toHaveBeenCalled();
  });

  it("returns empty array when no File rows match the paths (no doc-ref lookup)", async () => {
    const prisma = makeMockPrisma([], []);
    const result = await affectedPagesForCommit({
      prisma,
      repoId: "repo-1",
      changedPaths: ["src/missing.ts"],
    });
    expect(result).toEqual([]);
    expect(prisma.file.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.docCodeRef.findMany).not.toHaveBeenCalled();
  });

  it("deduplicates page ids when multiple files reference the same page", async () => {
    const prisma = makeMockPrisma(
      [{ id: "f1" }, { id: "f2" }],
      // Three refs across two files, but the same pageId appears twice.
      [{ pageId: "page-A" }, { pageId: "page-A" }, { pageId: "page-B" }],
    );
    const result = await affectedPagesForCommit({
      prisma,
      repoId: "repo-1",
      changedPaths: ["src/a.ts", "src/b.ts"],
    });
    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining(["page-A", "page-B"]));
  });

  it("scopes the File lookup to the supplied repoId", async () => {
    const prisma = makeMockPrisma([{ id: "f1" }], [{ pageId: "page-A" }]);
    await affectedPagesForCommit({
      prisma,
      repoId: "repo-XYZ",
      changedPaths: ["src/a.ts"],
    });
    const call = prisma.file.findMany.mock.calls[0]![0];
    expect(call.where.repoId).toBe("repo-XYZ");
  });
});
