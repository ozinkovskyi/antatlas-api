import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  repository: { findUnique: vi.fn() },
  spec: { findUnique: vi.fn() },
  specChangeSignal: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
  sourceFetchAudit: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
}));

vi.mock("@prisma/client", async () => {
  const actual = await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  return {
    ...actual,
    PrismaClient: vi.fn(() => mockPrisma),
  };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

const mockGetInstallationToken = vi.hoisted(() => vi.fn().mockResolvedValue("ghs_token"));
const mockGetFileContent = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/github.client.js", () => ({
  getInstallationToken: mockGetInstallationToken,
  getFileContent: mockGetFileContent,
}));

import { extractSpecDiff } from "../../jobs/extractSpecDiff.js";
import type { Job } from "bullmq";
import type { ExtractSpecDiffPayload } from "@antatlas/shared";

const SPEC_BEFORE = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get: { operationId: list }
  /orders/{id}:
    get: { operationId: getOne }
`;
const SPEC_AFTER = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get: { operationId: list }
`;

function makeJob(data: ExtractSpecDiffPayload): Job<ExtractSpecDiffPayload> {
  return { id: "spec-diff-1", data } as unknown as Job<ExtractSpecDiffPayload>;
}

const BASE: ExtractSpecDiffPayload = {
  orgId: "org-1",
  repoId: "repo-1",
  eventId: "evt-1",
  specPath: "openapi.yaml",
  beforeSha: "before-sha",
  afterSha: "after-sha",
};

const REPO = {
  id: "repo-1",
  name: "api-service",
  fullName: "acme/api-service",
  org: { githubConnection: { installationId: BigInt(999) } },
};

describe("extractSpecDiff (P1.3b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetInstallationToken.mockResolvedValue("ghs_token");
    mockPrisma.specChangeSignal.createMany.mockResolvedValue({ count: 0 });
  });

  it("writes SpecChangeSignal rows when endpoint is removed (BREAKING)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockPrisma.spec.findUnique.mockResolvedValue({ id: "spec-1" });
    mockGetFileContent
      .mockResolvedValueOnce(SPEC_AFTER)   // first call (after-sha)
      .mockResolvedValueOnce(SPEC_BEFORE); // second call (before-sha)

    const result = await extractSpecDiff(makeJob(BASE));

    expect(result).toEqual({ entries: 1, skipped: false });
    expect(mockPrisma.specChangeSignal.createMany).toHaveBeenCalledTimes(1);
    const data = mockPrisma.specChangeSignal.createMany.mock.calls[0]![0]
      .data as Array<{ changeType: string; pointer: string; specId: string; eventId: string }>;
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      changeType: "endpoint_removed",
      // P3.B.5 — pointer format is "METHOD /path" (the redesign-doc convention)
      // since parseSpecDetail keys endpoints by method+path.
      pointer: "GET /orders/{id}",
      specId: "spec-1",
      eventId: "evt-1",
    });
  });

  it("skips when Spec row not yet ingested (no signals written)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockPrisma.spec.findUnique.mockResolvedValue(null);

    const result = await extractSpecDiff(makeJob(BASE));

    expect(result).toEqual({ entries: 0, skipped: "spec-not-found" });
    expect(mockGetFileContent).not.toHaveBeenCalled();
    expect(mockPrisma.specChangeSignal.createMany).not.toHaveBeenCalled();
  });

  it("skips when repo / connection is missing", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(null);

    const result = await extractSpecDiff(makeJob(BASE));
    expect(result).toEqual({ entries: 0, skipped: "no-connection" });
    expect(mockGetFileContent).not.toHaveBeenCalled();
  });

  it("treats before-fetch failure as new spec (all endpoint_added)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockPrisma.spec.findUnique.mockResolvedValue({ id: "spec-1" });
    mockGetFileContent
      .mockResolvedValueOnce(SPEC_AFTER)
      .mockRejectedValueOnce(new Error("404 not found at parent sha"));

    const result = await extractSpecDiff(makeJob(BASE));
    expect(result.entries).toBeGreaterThan(0);
    const data = mockPrisma.specChangeSignal.createMany.mock.calls[0]![0]
      .data as Array<{ changeType: string }>;
    expect(data.every((e) => e.changeType === "endpoint_added")).toBe(true);
  });

  it("writes audit rows for both fetches (trust gate)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockPrisma.spec.findUnique.mockResolvedValue({ id: "spec-1" });
    mockGetFileContent
      .mockResolvedValueOnce(SPEC_AFTER)
      .mockResolvedValueOnce(SPEC_BEFORE);

    await extractSpecDiff(makeJob(BASE));

    // Two raw-content reads (after + before) → two audit rows
    expect(mockPrisma.sourceFetchAudit.create).toHaveBeenCalledTimes(2);
  });

  it("does not fetch a before-spec when beforeSha is null (initial commit)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockPrisma.spec.findUnique.mockResolvedValue({ id: "spec-1" });
    mockGetFileContent.mockResolvedValueOnce(SPEC_AFTER);

    const result = await extractSpecDiff(makeJob({ ...BASE, beforeSha: null }));
    expect(result.entries).toBeGreaterThan(0);
    expect(mockGetFileContent).toHaveBeenCalledTimes(1);
  });
});
