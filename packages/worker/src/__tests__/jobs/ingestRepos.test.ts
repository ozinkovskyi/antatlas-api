import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repository: {
      upsert: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      // P1.2d: ingestRepos consults this when repoIds is provided to map
      // internal ids back to GitHub repo ids for filtering.
      findMany: vi.fn().mockResolvedValue([]),
    },
    file: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
      // Win #2: bulk-load existing files to skip getFileCommits when blob unchanged.
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    spec: { findUnique: vi.fn(), upsert: vi.fn() },
    syncJob: { update: vi.fn() },
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/github.client.js", () => ({
  getInstallationToken: vi.fn(),
  listRepos: vi.fn(),
  getFileTree: vi.fn(),
  getFileCommits: vi.fn().mockResolvedValue([]),
  getFileContent: vi.fn(),
  // P1.2d: stubbed because backfill is exercised by its own dedicated test.
  listCommits: vi.fn().mockResolvedValue([]),
  getCommitDetail: vi.fn(),
}));

// P1.2d: stub the backfill helper so ingestRepos tests focus on ingest logic.
const mockBackfill = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ inserted: 0, alreadyPresent: 0, classifyEnqueued: 0, walked: 0 }),
);
vi.mock("../../jobs/backfillRepoChangeEvents.js", () => ({
  backfillRepoChangeEvents: mockBackfill,
}));

// Hoisted shared add() mock so we can assert on Queue.add calls across
// every `new Queue(...)` instance the worker creates (depQueue, etc.).
const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "queued" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import {
  getInstallationToken,
  listRepos,
  getFileTree,
  getFileContent,
  listCommits,
  getFileCommits,
} from "../../integrations/github.client.js";
import { processGitHubIngestion } from "../../jobs/ingestRepos.js";
import type { Job } from "bullmq";
import type { IngestReposPayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: IngestReposPayload): Job<IngestReposPayload> {
  return { data, updateProgress: vi.fn().mockResolvedValue(undefined) } as unknown as Job<IngestReposPayload>;
}

const SPEC_YAML = `
openapi: 3.0.0
info:
  title: Payments API
  version: 1.0.0
paths:
  /payments:
    get:
      operationId: listPayments
components:
  schemas:
    Payment:
      type: object
`;

const baseRepo = {
  id: 12345,
  name: "payments",
  full_name: "acme/payments",
  default_branch: "main",
  language: "TypeScript",
};

describe("ingestRepos — Spec.lastModifiedAt is contentHash-gated (G8)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getInstallationToken as ReturnType<typeof vi.fn>).mockResolvedValue("ghs-token");
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "repo-row-1" });
    (prisma.file.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.repository.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.spec.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "spec-row-1" });
  });

  it("first ingest: no existing Spec row → upsert called with a fresh lastModifiedAt", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "openapi.yaml", sha: "sha-v1", size: 200, type: "blob" },
    ]);
    (getFileContent as ReturnType<typeof vi.fn>).mockResolvedValue(SPEC_YAML);
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.spec.upsert).toHaveBeenCalledTimes(1);
    const call = (prisma.spec.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.create.contentHash).toBe("sha-v1");
    expect(call.create.lastModifiedAt).toBeInstanceOf(Date);
    expect(call.update.contentHash).toBe("sha-v1");
    expect(call.update.lastModifiedAt).toBeInstanceOf(Date);
  });

  it("re-ingest with SAME contentHash → no spec.upsert, no Spec.lastModifiedAt bump", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "openapi.yaml", sha: "sha-v1", size: 200, type: "blob" },
    ]);
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "spec-row-1",
      contentHash: "sha-v1",
    });

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.spec.upsert).not.toHaveBeenCalled();
    expect(getFileContent).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "openapi.yaml",
    );
  });

  it("re-ingest with DIFFERENT contentHash → upsert called with new lastModifiedAt", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "openapi.yaml", sha: "sha-v2", size: 250, type: "blob" },
    ]);
    (getFileContent as ReturnType<typeof vi.fn>).mockResolvedValue(SPEC_YAML);
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "spec-row-1",
      contentHash: "sha-v1",
    });

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.spec.upsert).toHaveBeenCalledTimes(1);
    const call = (prisma.spec.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.update.contentHash).toBe("sha-v2");
    expect(call.update.lastModifiedAt).toBeInstanceOf(Date);
  });

  it("malformed spec content → no upsert, no crash (logger.warn path)", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "openapi.yaml", sha: "sha-bad", size: 100, type: "blob" },
    ]);
    (getFileContent as ReturnType<typeof vi.fn>).mockResolvedValue(": :: not yaml ::");
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.spec.upsert).not.toHaveBeenCalled();
  });
});

describe("ingestRepos — B5.10 prunes File rows removed from the GitHub tree", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getInstallationToken as ReturnType<typeof vi.fn>).mockResolvedValue("ghs-token");
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "repo-row-1" });
    (prisma.file.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.repository.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("calls file.deleteMany scoped to the repo with notIn the current tree paths", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "src/kept.ts", sha: "sha-1", size: 10, type: "blob" },
      { path: "src/also-kept.ts", sha: "sha-2", size: 20, type: "blob" },
    ]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.file.deleteMany).toHaveBeenCalledTimes(1);
    const call = (prisma.file.deleteMany as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.where.repoId).toBe("repo-row-1");
    expect(call.where.path.notIn).toEqual(["src/kept.ts", "src/also-kept.ts"]);
  });

  it("empty tree → deleteMany called with notIn:[] so every File row for the repo is wiped", async () => {
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(prisma.file.deleteMany).toHaveBeenCalledTimes(1);
    const call = (prisma.file.deleteMany as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.where.repoId).toBe("repo-row-1");
    expect(call.where.path.notIn).toEqual([]);
  });

  it("P1.2d — repoIds filter restricts ingest to only the requested repo (no org-wide blast)", async () => {
    // Three repos returned by GitHub, but only repo-row-target is requested.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "repo-a", full_name: "acme/repo-a", default_branch: "main", language: "TypeScript" },
      { id: 200, name: "repo-target", full_name: "acme/repo-target", default_branch: "main", language: "TypeScript" },
      { id: 300, name: "repo-c", full_name: "acme/repo-c", default_branch: "main", language: "TypeScript" },
    ]);
    // findMany maps the requested internal id → its githubRepoId
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { githubRepoId: BigInt(200) },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-target",
      orgId: "org-1",
      name: "repo-target",
      fullName: "acme/repo-target",
      defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({
        orgId: "org-1",
        installationId: 1,
        repoIds: ["repo-target"],
      }),
    );

    // Only one upsert (the target), not three.
    expect(prisma.repository.upsert).toHaveBeenCalledTimes(1);
    const upsertedFullName = (prisma.repository.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0]
      .create.fullName;
    expect(upsertedFullName).toBe("acme/repo-target");

    // The "no longer accessible" cleanup must NOT fire on a scoped sync —
    // otherwise we'd wipe every other repo in the org.
    expect(prisma.repository.deleteMany).not.toHaveBeenCalled();

    // Backfill should be invoked exactly once for the target repo.
    expect(mockBackfill).toHaveBeenCalledTimes(1);
    expect(mockBackfill.mock.calls[0]![1]).toMatchObject({
      id: "repo-target",
      fullName: "acme/repo-target",
      orgId: "org-1",
    });
  });

  it("P1.2d — backfill called once per ingested repo on org-wide sync", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
      { id: 2, name: "b", full_name: "acme/b", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { name: string; orgId: string; fullName: string } }) =>
        Promise.resolve({
          id: `row-${create.name}`,
          orgId: create.orgId,
          name: create.name,
          fullName: create.fullName,
          defaultBranch: "main",
        }),
    );
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(mockBackfill).toHaveBeenCalledTimes(2);
    const backfilledNames = mockBackfill.mock.calls.map((c) => c[1].name);
    expect(backfilledNames).toEqual(["a", "b"]);
  });

  // ─── githubRepoIds filter (924d940 — Manage access → Sync only new) ──

  it("githubRepoIds filter narrows listRepos output to only the new repos (924d940)", async () => {
    // Three repos in the GitHub installation; the API computed that only
    // id 200 is brand-new (the others already have DB rows). Worker should
    // ingest only the target.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "old-a", full_name: "acme/old-a", default_branch: "main", language: "TypeScript" },
      { id: 200, name: "new-target", full_name: "acme/new-target", default_branch: "main", language: "TypeScript" },
      { id: 300, name: "old-c", full_name: "acme/old-c", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-new",
      orgId: "org-1",
      name: "new-target",
      fullName: "acme/new-target",
      defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({
        orgId: "org-1",
        installationId: 1,
        githubRepoIds: ["200"],
      }),
    );

    expect(prisma.repository.upsert).toHaveBeenCalledTimes(1);
    const upsertedFullName = (prisma.repository.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0]
      .create.fullName;
    expect(upsertedFullName).toBe("acme/new-target");
    // No DB lookup needed for this filter — repo doesn't exist in DB yet.
    expect(prisma.repository.findMany).not.toHaveBeenCalled();
    // Regression guard (May 2026 data-loss bug): the "no longer
    // accessible" cleanup must NOT fire when scoped to githubRepoIds.
    // The bug pre-fix: filtered `repos` to just [200], then
    // deleteMany'd every other repo in the org — full data wipe.
    expect(prisma.repository.deleteMany).not.toHaveBeenCalled();
  });

  it("scopedToGithubRepoIds regression: existing repos NOT in the new-ids list survive the sync (data-loss fix, May 2026)", async () => {
    // Reproduce the exact failure mode: GitHub returns the full set
    // (old1, old2, new), the worker is asked to ingest only the new
    // repo via githubRepoIds. Pre-fix the worker filtered repos to
    // just [new], then deleted old1+old2 via deleteMany notIn [new].
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "old1", full_name: "acme/old1", default_branch: "main", language: "TypeScript" },
      { id: 200, name: "old2", full_name: "acme/old2", default_branch: "main", language: "TypeScript" },
      { id: 999, name: "new", full_name: "acme/new", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-new",
      orgId: "org-1",
      name: "new",
      fullName: "acme/new",
      defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({ orgId: "org-1", installationId: 1, githubRepoIds: ["999"] }),
    );

    // Only the new repo upserts.
    expect(prisma.repository.upsert).toHaveBeenCalledTimes(1);
    // No deleteMany — old1 + old2 are preserved.
    expect(prisma.repository.deleteMany).not.toHaveBeenCalled();
  });

  it("empty githubRepoIds array does NOT filter (acts like undefined)", async () => {
    // The worker's guard is `!!(githubRepoIds && githubRepoIds.length > 0)`
    // — empty array should fall through to no filter.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
      { id: 200, name: "b", full_name: "acme/b", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { name: string; orgId: string; fullName: string } }) =>
        Promise.resolve({
          id: `row-${create.name}`,
          orgId: create.orgId,
          name: create.name,
          fullName: create.fullName,
          defaultBranch: "main",
        }),
    );
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({ orgId: "org-1", installationId: 1, githubRepoIds: [] }),
    );

    // Both repos ingested, not zero — empty array isn't a "match nothing" filter.
    expect(prisma.repository.upsert).toHaveBeenCalledTimes(2);
  });

  it("repoIds and githubRepoIds together: intersection (no current flow uses this; locked in for safety)", async () => {
    // GitHub returns 3 repos. repoIds restricts to {200,300}; githubRepoIds
    // restricts to {300}. Intersection: only 300 should be ingested.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
      { id: 200, name: "b", full_name: "acme/b", default_branch: "main", language: "TypeScript" },
      { id: 300, name: "c", full_name: "acme/c", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { githubRepoId: BigInt(200) },
      { githubRepoId: BigInt(300) },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-c",
      orgId: "org-1",
      name: "c",
      fullName: "acme/c",
      defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({
        orgId: "org-1",
        installationId: 1,
        repoIds: ["repo-200", "repo-300"],
        githubRepoIds: ["300"],
      }),
    );

    expect(prisma.repository.upsert).toHaveBeenCalledTimes(1);
    expect(
      (prisma.repository.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0].create.fullName,
    ).toBe("acme/c");
  });

  // ─── Post-ingest chain dispatch (load-bearing for the user's "newly-
  //     synced repo gets matched against existing Confluence docs" flow) ──

  it("dispatches EXTRACT_DEPENDENCIES at the end of an org-wide sync (the chain entrypoint)", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "row-a", orgId: "org-1", name: "a", fullName: "acme/a", defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    // The chain runs: linkDocsToCode + computeFreshness only fire because
    // EXTRACT_DEPENDENCIES → BUILD_ARCHITECTURE → LINK_DOCS_TO_CODE chain
    // starts here. If this dispatch ever silently regresses, the user's
    // post-sync match-against-Confluence flow breaks.
    const extractCall = mockQueueAdd.mock.calls.find((c) => c[0] === "extract-dependencies");
    expect(extractCall).toBeDefined();
    expect(extractCall![1]).toMatchObject({ orgId: "org-1" });
  });

  // ─── GitHub-sync speedup #2: skip per-file getFileCommits when blob unchanged ───
  //
  // Pre-fix: per-file getFileCommits ran sequentially for every code file
  // in the tree (up to 500) regardless of whether the blob actually changed
  // — that's ~30s of wasted GitHub calls per stable repo. Post-fix: a bulk
  // findMany builds a path→contentHash map; the loop skips files whose
  // tree-side SHA matches the stored contentHash.
  it("Win #2 — skips getFileCommits when File.contentHash equals tree-side SHA (blob unchanged)", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: null,  // force full ingest path
    });
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "new-head", commit: {}, parents: [] },
    ]);
    // Four code files in tree: two with unchanged blobs (skip), two new.
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "src/a.ts", sha: "blob-a-same", size: 100, type: "blob" },
      { path: "src/b.ts", sha: "blob-b-same", size: 200, type: "blob" },
      { path: "src/c.ts", sha: "blob-c-new",  size: 300, type: "blob" },
      { path: "src/d.ts", sha: "blob-d-new",  size: 400, type: "blob" },
    ]);
    // Existing rows for a.ts and b.ts with matching contentHash → skip.
    // c.ts has a STALE hash, d.ts has no row → fetch.
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "src/a.ts", contentHash: "blob-a-same" },
      { path: "src/b.ts", contentHash: "blob-b-same" },
      { path: "src/c.ts", contentHash: "blob-c-OLD" },
    ]);
    (getFileCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "commit-1", commit: { author: { date: "2026-05-22T00:00:00Z", name: "alice" } } },
    ]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    // Only c.ts (stale hash) + d.ts (no row) should trigger API calls.
    const calls = (getFileCommits as ReturnType<typeof vi.fn>).mock.calls;
    const calledPaths = calls.map((c) => c[3]).sort();
    expect(calledPaths).toEqual(["src/c.ts", "src/d.ts"]);
  });

  it("Win #2 — all blobs match → ZERO getFileCommits calls", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: null,
    });
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "any-head", commit: {}, parents: [] },
    ]);
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "src/x.ts", sha: "blob-x", size: 100, type: "blob" },
      { path: "src/y.ts", sha: "blob-y", size: 200, type: "blob" },
    ]);
    (prisma.file.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: "src/x.ts", contentHash: "blob-x" },
      { path: "src/y.ts", contentHash: "blob-y" },
    ]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(getFileCommits).not.toHaveBeenCalled();
  });

  // ─── GitHub-sync speedup #1: early-exit when HEAD unchanged ──────────
  //
  // Probe via listCommits(perPage=1) before walking the tree. If the
  // current defaultBranch HEAD equals repo.lastSyncedHeadSha, skip
  // getFileTree + per-file getFileCommits + backfill entirely. Saves
  // 30-120s per unchanged repo on a typical refresh.
  it("Win #1 — skips ingest when probe HEAD matches lastSyncedHeadSha", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: "head-abc-123",
    });
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "head-abc-123", commit: {}, parents: [] },
    ]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    // Tree walk skipped, backfill skipped, no progress-band-end update.
    expect(getFileTree).not.toHaveBeenCalled();
    expect(mockBackfill).not.toHaveBeenCalled();
    expect(prisma.repository.update).not.toHaveBeenCalled();
    // Probe DID happen — single API call with perPage=1.
    expect(listCommits).toHaveBeenCalledWith(
      expect.anything(),
      "acme",
      "payments",
      expect.objectContaining({ sha: "main", perPage: 1 }),
    );
  });

  it("Win #1 — proceeds + writes new HEAD when probe differs from lastSyncedHeadSha", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: "old-head-xxx",
    });
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "new-head-yyy", commit: {}, parents: [] },
    ]);
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(getFileTree).toHaveBeenCalled();
    expect(mockBackfill).toHaveBeenCalled();
    // Final update writes the NEW HEAD sha.
    expect(prisma.repository.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "repo-row-1" },
        data: expect.objectContaining({ lastSyncedHeadSha: "new-head-yyy" }),
      }),
    );
  });

  it("Win #1 — cold start (lastSyncedHeadSha=null) proceeds and records first HEAD", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: null,
    });
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sha: "first-head-zzz", commit: {}, parents: [] },
    ]);
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    expect(getFileTree).toHaveBeenCalled();
    expect(prisma.repository.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedHeadSha: "first-head-zzz" }),
      }),
    );
  });

  it("Win #1 — empty probe (orphan/empty repo) proceeds with full ingest and does NOT write a bogus HEAD", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repo-row-1",
      orgId: "org-1",
      name: "payments",
      fullName: "acme/payments",
      defaultBranch: "main",
      lastSyncedHeadSha: null,
    });
    // Probe returns no commits — empty repo / new repo with no history.
    (listCommits as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await expect(
      processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 })),
    ).resolves.not.toThrow();

    expect(getFileTree).toHaveBeenCalled();
    // Final update is called, but WITHOUT lastSyncedHeadSha (currentHead was null).
    const updateCall = (prisma.repository.update as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(updateCall?.data).not.toHaveProperty("lastSyncedHeadSha");
  });

  // ─── GitHub-sync speedup #7: parallel repos with concurrency=3 + monotonic progress ───
  //
  // The outer repos loop was sequential. Win #7 wraps it in chunked
  // Promise.allSettled (concurrency=3) so multiple repos ingest in
  // parallel. Cold-start of 8 repos dropped from ~9 min → ~3-4 min.
  // A monotonic progress guard prevents the dashboard spinner from
  // visibly bouncing backwards when 3 repos write to syncJob.progress
  // out of order.
  it("Win #7 — processes repos in parallel batches of 3 (calls getFileTree concurrently)", async () => {
    // 6 repos → 2 batches of 3. Use a delay-controlled mock so we can
    // observe parallelism: if processing were sequential, getFileTree
    // would be called 1-at-a-time. In parallel, calls 1-3 fire before
    // any resolves.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({
        id: 100 + i,
        name: `r${i}`,
        full_name: `acme/r${i}`,
        default_branch: "main",
        language: "TypeScript",
      })),
    );
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { name: string; orgId: string; fullName: string } }) =>
        Promise.resolve({
          id: `row-${create.name}`,
          orgId: create.orgId,
          name: create.name,
          fullName: create.fullName,
          defaultBranch: "main",
          lastSyncedHeadSha: null,
        }),
    );
    let activeFileTreeCalls = 0;
    let maxActiveFileTreeCalls = 0;
    (getFileTree as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      activeFileTreeCalls += 1;
      if (activeFileTreeCalls > maxActiveFileTreeCalls) {
        maxActiveFileTreeCalls = activeFileTreeCalls;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      activeFileTreeCalls -= 1;
      return [];
    });

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    // All 6 repos still get ingested.
    expect(getFileTree).toHaveBeenCalledTimes(6);
    // At the peak we should have seen 3 concurrent calls (the chunk size).
    expect(maxActiveFileTreeCalls).toBe(3);
  });

  it("Win #7 — one repo's failure does NOT abort the whole batch (Promise.allSettled isolation)", async () => {
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
      { id: 2, name: "b-fails", full_name: "acme/b-fails", default_branch: "main", language: "TypeScript" },
      { id: 3, name: "c", full_name: "acme/c", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { name: string; orgId: string; fullName: string } }) =>
        Promise.resolve({
          id: `row-${create.name}`,
          orgId: create.orgId,
          name: create.name,
          fullName: create.fullName,
          defaultBranch: "main",
          lastSyncedHeadSha: null,
        }),
    );
    // Middle repo's getFileTree throws. The other two should still upsert
    // + reach the final repository.update (which writes lastSyncedHeadSha).
    (getFileTree as ReturnType<typeof vi.fn>).mockImplementation(
      async (_token, _owner, name: string) => {
        if (name === "b-fails") throw new Error("simulated tree fetch failure");
        return [];
      },
    );

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1 }));

    // Both surviving repos hit the final repository.update writing lastSyncedHeadSha.
    // The failing one stops at the file-tree step → no final update for it.
    const finalUpdates = (prisma.repository.update as ReturnType<typeof vi.fn>).mock.calls;
    const updatedRepoIds = finalUpdates.map((c) => c[0].where.id).sort();
    expect(updatedRepoIds).toEqual(["row-a", "row-c"]);
  });

  it("Win #7 — progress writes are monotonically non-decreasing under parallel out-of-order callbacks", async () => {
    // Simulate the realistic case: 3 repos in a batch, each emitting
    // progress at staggered stages. Without the monotonic guard, the
    // final syncJob.update calls would visibly bounce around. With it,
    // each successive syncJob.update receives a value >= the prior.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 1, name: "a", full_name: "acme/a", default_branch: "main", language: "TypeScript" },
      { id: 2, name: "b", full_name: "acme/b", default_branch: "main", language: "TypeScript" },
      { id: 3, name: "c", full_name: "acme/c", default_branch: "main", language: "TypeScript" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { name: string; orgId: string; fullName: string } }) =>
        Promise.resolve({
          id: `row-${create.name}`,
          orgId: create.orgId,
          name: create.name,
          fullName: create.fullName,
          defaultBranch: "main",
          lastSyncedHeadSha: null,
        }),
    );
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(makeJob({ orgId: "org-1", installationId: 1, syncJobId: "sync-1" }));

    // Extract every syncJob.update progress value, in invocation order.
    const progressWrites = (prisma.syncJob.update as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0].data?.progress)
      .filter((p): p is number => typeof p === "number");

    // Each value must be >= the previous one — no backwards motion.
    for (let i = 1; i < progressWrites.length; i++) {
      expect(progressWrites[i]).toBeGreaterThanOrEqual(progressWrites[i - 1]!);
    }
  });

  it("dispatches EXTRACT_DEPENDENCIES even when scoped to githubRepoIds (newly-added repos still kick off matching)", async () => {
    // The user's "Done on GitHub? Sync now" flow lands here. It MUST
    // dispatch the chain — otherwise the new repo gets ingested but
    // never matched against Confluence and never appears in
    // /freshness/undocumented.
    (listRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 100, name: "old", full_name: "acme/old", default_branch: "main", language: "ts" },
      { id: 200, name: "new", full_name: "acme/new", default_branch: "main", language: "ts" },
    ]);
    (prisma.repository.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "row-new", orgId: "org-1", name: "new", fullName: "acme/new", defaultBranch: "main",
    });
    (getFileTree as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await processGitHubIngestion(
      makeJob({ orgId: "org-1", installationId: 1, githubRepoIds: ["200"] }),
    );

    expect(mockQueueAdd.mock.calls.some((c) => c[0] === "extract-dependencies")).toBe(true);
  });
});
