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
    file: { upsert: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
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

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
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
});
