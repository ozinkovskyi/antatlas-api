import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repository: { findMany: vi.fn() },
    serviceNode: { upsert: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serviceEdge: { upsert: vi.fn() },
    dependency: { findMany: vi.fn().mockResolvedValue([]) },
    docCodeRef: { findMany: vi.fn().mockResolvedValue([]) },
    confluenceConnection: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { process } from "../../jobs/buildArchitecture.js";
import type { Job } from "bullmq";
import type { BuildArchitecturePayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: BuildArchitecturePayload): Job<BuildArchitecturePayload> {
  return { data } as Job<BuildArchitecturePayload>;
}

function file(id: string, path: string) {
  const lastDot = path.lastIndexOf(".");
  return { id, path, extension: lastDot === -1 ? null : path.slice(lastDot) };
}

describe("buildArchitecture (G6)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (prisma.dependency.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.confluenceConnection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.serviceNode.upsert as ReturnType<typeof vi.fn>).mockImplementation(async ({ where, create }: { where: { orgId_name: { name: string } }; create: { name: string; repoId: string; basePath: string } }) => ({
      id: `node-${where.orgId_name.name}`,
      name: create.name,
      repoId: create.repoId,
      basePath: create.basePath ?? "",
    }));
    (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.serviceEdge.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("single-repo (no monorepo dirs): one ServiceNode is created spanning the whole repo", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "repo-A",
        name: "payments",
        fullName: "acme/payments",
        language: "TypeScript",
        files: [file("f1", "src/index.ts"), file("f2", "src/server.ts")],
      },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.serviceNode.upsert).toHaveBeenCalledTimes(1);
    const call = (prisma.serviceNode.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.where.orgId_name).toEqual({ orgId: "org-1", name: "payments" });
    expect(call.create.basePath).toBe("");
    expect(call.create.fileCount).toBe(2);
  });

  it("monorepo (packages/* dirs): one ServiceNode per package", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "repo-A",
        name: "platform",
        fullName: "acme/platform",
        language: "TypeScript",
        files: [
          file("f1", "packages/api/src/index.ts"),
          file("f2", "packages/api/src/routes.ts"),
          file("f3", "packages/worker/src/job.ts"),
          file("f4", "README.md"), // not in any service dir
        ],
      },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.serviceNode.upsert).toHaveBeenCalledTimes(2);
    const names = (prisma.serviceNode.upsert as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as { create: { name: string } }).create.name,
    );
    expect(names).toEqual(expect.arrayContaining(["platform/api", "platform/worker"]));
    const apiCall = (prisma.serviceNode.upsert as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => (c[0] as { create: { name: string } }).create.name === "platform/api",
    )![0];
    expect(apiCall.create.basePath).toBe("packages/api");
    expect(apiCall.create.fileCount).toBe(2);
  });

  it("service edges: cross-node dependencies aggregate by (source, target, type) with cumulative weight", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "repo-A",
        name: "platform",
        fullName: "acme/platform",
        language: "TypeScript",
        files: [
          file("api1", "packages/api/src/a.ts"),
          file("api2", "packages/api/src/b.ts"),
          file("worker1", "packages/worker/src/x.ts"),
          file("worker2", "packages/worker/src/y.ts"),
        ],
      },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-api", name: "platform/api", repoId: "repo-A", basePath: "packages/api" },
      { id: "node-worker", name: "platform/worker", repoId: "repo-A", basePath: "packages/worker" },
    ]);
    (prisma.dependency.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { sourceFileId: "api1", targetFileId: "worker1", dependencyType: "import" },
      { sourceFileId: "api2", targetFileId: "worker2", dependencyType: "import" }, // collapses with above
      { sourceFileId: "api1", targetFileId: "worker1", dependencyType: "rest_call" }, // distinct edgeType
      { sourceFileId: "api1", targetFileId: "api2", dependencyType: "import" }, // self-edge: skipped
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.serviceEdge.upsert).toHaveBeenCalledTimes(2);
    const calls = (prisma.serviceEdge.upsert as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as {
      where: { sourceNodeId_targetNodeId_edgeType: { sourceNodeId: string; targetNodeId: string; edgeType: string } };
      create: { weight: number };
    });
    const importEdge = calls.find((c) => c.where.sourceNodeId_targetNodeId_edgeType.edgeType === "import");
    const restEdge = calls.find((c) => c.where.sourceNodeId_targetNodeId_edgeType.edgeType === "rest_call");
    expect(importEdge!.create.weight).toBe(2);
    expect(restEdge!.create.weight).toBe(1);
    expect(importEdge!.where.sourceNodeId_targetNodeId_edgeType.sourceNodeId).toBe("node-api");
    expect(importEdge!.where.sourceNodeId_targetNodeId_edgeType.targetNodeId).toBe("node-worker");
  });

  it("healthScore: all-fresh refs → node updated with healthScore='fresh'", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "repo-A", name: "payments", fullName: "acme/payments", language: "TypeScript", files: [file("f1", "src/index.ts")] },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
    ]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { page: { freshnessScores: [{ score: "fresh" }] } },
      { page: { freshnessScores: [{ score: "fresh" }] } },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.serviceNode.update).toHaveBeenCalledWith({
      where: { id: "node-payments" },
      data: { healthScore: "fresh" },
    });
  });

  it("healthScore: mix of fresh+stale → bucketed by avg ((0+2)/2 = 1 → 'drifting')", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "repo-A", name: "payments", fullName: "acme/payments", language: "TypeScript", files: [file("f1", "src/index.ts")] },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
    ]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { page: { freshnessScores: [{ score: "fresh" }] } },
      { page: { freshnessScores: [{ score: "stale" }] } },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    const update = (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(update.data.healthScore).toBe("drifting");
  });

  it("healthScore: all-dead refs → 'dead'", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "repo-A", name: "payments", fullName: "acme/payments", language: "TypeScript", files: [file("f1", "src/index.ts")] },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
    ]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { page: { freshnessScores: [{ score: "dead" }] } },
      { page: { freshnessScores: [{ score: "dead" }] } },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    const update = (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(update.data.healthScore).toBe("dead");
  });

  it("healthScore: zero freshness scores → defaults to 'fresh' (avg=0 path)", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "repo-A", name: "payments", fullName: "acme/payments", language: "TypeScript", files: [file("f1", "src/index.ts")] },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
    ]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    const update = (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(update.data.healthScore).toBe("fresh");
  });

  it("healthScore is scoped per-node, not org-wide: api node sees only api docs, worker node sees only worker docs", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "repo-A",
        name: "platform",
        fullName: "acme/platform",
        language: "TypeScript",
        files: [
          file("api1", "packages/api/src/a.ts"),
          file("worker1", "packages/worker/src/x.ts"),
        ],
      },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-api", name: "platform/api", repoId: "repo-A", basePath: "packages/api" },
      { id: "node-worker", name: "platform/worker", repoId: "repo-A", basePath: "packages/worker" },
    ]);
    (prisma.docCodeRef.findMany as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where: { file: { repoId: string; path?: { startsWith: string } } } }) => {
        if (where.file.path?.startsWith === "packages/api") {
          return [{ page: { freshnessScores: [{ score: "fresh" }] } }];
        }
        if (where.file.path?.startsWith === "packages/worker") {
          return [{ page: { freshnessScores: [{ score: "dead" }] } }];
        }
        return [];
      },
    );

    await process(makeJob({ orgId: "org-1" }));

    const updates = (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as { where: { id: string }; data: { healthScore: string } },
    );
    const apiUpdate = updates.find((u) => u.where.id === "node-api");
    const workerUpdate = updates.find((u) => u.where.id === "node-worker");
    // Regression guard: previously the query was org-scoped so both nodes saw
    // the same docs and got the same score. After the fix, scores differ.
    expect(apiUpdate!.data.healthScore).toBe("fresh");
    expect(workerUpdate!.data.healthScore).toBe("dead");
  });

  it("multi-repo: each repo produces its own ServiceNode and update", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "repo-A", name: "payments", fullName: "acme/payments", language: "TypeScript", files: [file("f1", "src/a.ts")] },
      { id: "repo-B", name: "billing", fullName: "acme/billing", language: "Go", files: [file("f2", "main.go")] },
    ]);
    (prisma.serviceNode.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node-payments", name: "payments", repoId: "repo-A", basePath: "" },
      { id: "node-billing", name: "billing", repoId: "repo-B", basePath: "" },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.serviceNode.upsert).toHaveBeenCalledTimes(2);
    const upsertedNames = (prisma.serviceNode.upsert as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as { create: { name: string } }).create.name,
    );
    expect(upsertedNames).toEqual(expect.arrayContaining(["payments", "billing"]));

    const updateIds = (prisma.serviceNode.update as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as { where: { id: string } }).where.id,
    );
    expect(updateIds).toEqual(expect.arrayContaining(["node-payments", "node-billing"]));
  });
});
