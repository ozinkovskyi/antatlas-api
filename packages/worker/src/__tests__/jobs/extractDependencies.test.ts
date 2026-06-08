import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repository: {
      findMany: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    file: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    dependency: {
      upsert: vi.fn().mockResolvedValue({}),
    },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/github.client.js", () => ({
  getInstallationToken: vi.fn().mockResolvedValue("ghs-token"),
  getFileContent: vi.fn().mockResolvedValue(""),
}));

vi.mock("../../parsers/treeSitter.js", () => ({
  getParserForExtension: vi.fn().mockResolvedValue(() => []),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "queued" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { processExtractDependencies } from "../../jobs/extractDependencies.js";
import { getFileContent } from "../../integrations/github.client.js";
import type { Job } from "bullmq";
import type { ExtractDependenciesPayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: ExtractDependenciesPayload): Job<ExtractDependenciesPayload> {
  return { data, id: "job-1" } as Job<ExtractDependenciesPayload>;
}

const baseRepoRow = {
  id: "repo-1",
  orgId: "org-1",
  name: "payments",
  fullName: "acme/payments",
  defaultBranch: "main",
  org: { githubConnection: { installationId: BigInt(123) } },
};

describe("extractDependencies — Win #11 skip-already-extracted", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  // Pre-fix: extractDependencies re-walked every code file in every repo
  // on every run, fetching each file's content from GitHub sequentially.
  // ~84% of the "Analyzing changes…" pill duration lived here. Win #11
  // skips the per-file loop entirely when the dependency graph is already
  // current (Repository.lastDepsExtractedHeadSha matches the
  // ingestRepos-written lastSyncedHeadSha).
  it("skips per-file work when lastSyncedHeadSha === lastDepsExtractedHeadSha", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...baseRepoRow,
        lastSyncedHeadSha: "abc1234",
        lastDepsExtractedHeadSha: "abc1234",
      },
    ]);

    await processExtractDependencies(makeJob({ orgId: "org-1" }));

    // Per-file work skipped entirely.
    expect(prisma.file.findMany).not.toHaveBeenCalled();
    expect(getFileContent).not.toHaveBeenCalled();
    // No update needed (SHA already matches).
    expect(prisma.repository.update).not.toHaveBeenCalled();
    // Chain still dispatches build-architecture.
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "build-architecture",
      expect.objectContaining({ orgId: "org-1" }),
      expect.objectContaining({ jobId: expect.stringContaining("buildArch_org-1_") }),
    );
  });

  it("proceeds + writes new lastDepsExtractedHeadSha when SHAs differ", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...baseRepoRow,
        lastSyncedHeadSha: "new-head",
        lastDepsExtractedHeadSha: "stale-head",
      },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processExtractDependencies(makeJob({ orgId: "org-1" }));

    // Per-file load happened.
    expect(prisma.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ repoId: "repo-1" }) }),
    );
    // Final update wrote the new sync sha.
    expect(prisma.repository.update).toHaveBeenCalledWith({
      where: { id: "repo-1" },
      data: { lastDepsExtractedHeadSha: "new-head" },
    });
  });

  it("cold start: lastDepsExtractedHeadSha=null proceeds + records the new SHA", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...baseRepoRow,
        lastSyncedHeadSha: "fresh-head",
        lastDepsExtractedHeadSha: null,
      },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processExtractDependencies(makeJob({ orgId: "org-1" }));

    expect(prisma.file.findMany).toHaveBeenCalled();
    expect(prisma.repository.update).toHaveBeenCalledWith({
      where: { id: "repo-1" },
      data: { lastDepsExtractedHeadSha: "fresh-head" },
    });
  });

  it("when lastSyncedHeadSha is null (ingestRepos hasn't recorded a HEAD yet), proceeds but does NOT write a bogus SHA", async () => {
    // Defensive case: the repo row exists but ingestRepos never wrote a
    // HEAD sha (e.g. fresh DB before Win #1 migration was applied, or a
    // repo whose ingest failed before reaching the final update). Don't
    // skip (we can't trust nothing changed); proceed but don't write
    // null over null.
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...baseRepoRow,
        lastSyncedHeadSha: null,
        lastDepsExtractedHeadSha: null,
      },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processExtractDependencies(makeJob({ orgId: "org-1" }));

    expect(prisma.file.findMany).toHaveBeenCalled();
    // Don't pollute the column with null when we have no HEAD to record.
    expect(prisma.repository.update).not.toHaveBeenCalled();
  });

  // GitHub-sync speedup #12 — per-file fetch+parse+upsert runs in
  // concurrent batches of FILE_CONCURRENCY=8 instead of sequentially.
  // Wall-time for N files should scale by ~ceil(N/8) × delay, not N × delay.
  it("Win #12 — getFileContent runs in parallel batches per repo", async () => {
    const DELAY_MS = 50;
    const N = 24;  // 3 full batches of 8
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        ...baseRepoRow,
        lastSyncedHeadSha: "fresh-head",
        lastDepsExtractedHeadSha: null,
      },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      Array.from({ length: N }, (_, i) => ({
        id: `file-${i}`,
        path: `src/f${i}.ts`,
        extension: ".ts",
      })),
    );
    // Each getFileContent sleeps DELAY_MS before resolving.
    (getFileContent as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(""), DELAY_MS)),
    );

    const start = Date.now();
    await processExtractDependencies(makeJob({ orgId: "org-1" }));
    const elapsed = Date.now() - start;

    expect(getFileContent).toHaveBeenCalledTimes(N);
    // Sequential would be N × DELAY_MS = 1200ms. Parallel-with-concurrency-8
    // is ceil(24/8) × DELAY_MS = 150ms. Allow slack for CI noise — half
    // the sequential baseline is plenty.
    const sequentialBaseline = N * DELAY_MS;
    expect(elapsed).toBeLessThan(sequentialBaseline / 2);
  });

  it("processes multiple repos: skips current ones, processes stale ones", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      // Repo A: current — skip
      {
        ...baseRepoRow,
        id: "repo-a",
        name: "repo-a",
        fullName: "acme/repo-a",
        lastSyncedHeadSha: "sha-a",
        lastDepsExtractedHeadSha: "sha-a",
      },
      // Repo B: stale — process
      {
        ...baseRepoRow,
        id: "repo-b",
        name: "repo-b",
        fullName: "acme/repo-b",
        lastSyncedHeadSha: "sha-b-new",
        lastDepsExtractedHeadSha: "sha-b-old",
      },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processExtractDependencies(makeJob({ orgId: "org-1" }));

    // file.findMany called exactly once — for repo-b only.
    expect(prisma.file.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ repoId: "repo-b" }) }),
    );
    // Repo B's lastDepsExtractedHeadSha gets written.
    expect(prisma.repository.update).toHaveBeenCalledWith({
      where: { id: "repo-b" },
      data: { lastDepsExtractedHeadSha: "sha-b-new" },
    });
    // Repo A is untouched.
    const updateCalls = (prisma.repository.update as ReturnType<typeof vi.fn>).mock.calls;
    expect(updateCalls.filter((c) => c[0].where.id === "repo-a")).toHaveLength(0);
  });
});
