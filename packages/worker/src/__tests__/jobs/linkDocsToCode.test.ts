import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    repository: { findMany: vi.fn() },
    confluencePage: { findMany: vi.fn() },
    docCodeRef: { create: vi.fn() },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: vi.fn(),
  LINKING_SYSTEM_PROMPT: "link docs to code",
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
import { callClaude } from "../../integrations/claude.client.js";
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

const baseSpace = {
  id: "space-1",
  key: "SVC",
  orgId: "org-1",
};

describe("linkDocsToCode job", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "cf-token",
      cloudId: "cloud-123",
    });
  });

  it("creates a ref via Layer 1 regex: explicit file path in content", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "page-1", title: "Handler Docs", confluencePageId: "cf-p-1", space: baseSpace },
    ]);
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "See the implementation at src/handler.ts for details"
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fileId: "file-1",
          repoId: "repo-1",
          refType: "file_path",
        }),
      })
    );
  });

  it("creates a ref via Layer 2 heuristic: page title contains repo name", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "page-2", title: "my-service Architecture", confluencePageId: "cf-p-2", space: baseSpace },
    ]);
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "This page describes the service architecture."
    );
    // Only 1 heuristic ref; LLM fallback kicks in — return empty links so we can assert heuristic ref was created
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ links: [] }));

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docCodeRef.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ repoId: "repo-1", refType: "service_name" }),
      })
    );
  });

  it("falls through to Layer 3 LLM when no regex/heuristic matches", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "page-3", title: "Quarterly Review", confluencePageId: "cf-p-3", space: baseSpace },
    ]);
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "This is a quarterly business review document with no code references."
    );
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ links: [{ repoName: "my-service", filePaths: ["src/handler.ts"], confidence: 0.7 }] })
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).toHaveBeenCalled();
    expect(prisma.docCodeRef.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ refType: "llm_inferred", confidence: 0.7 }),
      })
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
      expect.objectContaining({ orgId: "org-1" })
    );
  });

  it("skips LLM if there are already 2+ refs from earlier layers", async () => {
    (prisma.repository.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([baseRepo]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-4",
        title: "my-service",
        confluencePageId: "cf-p-4",
        space: { ...baseSpace, key: "SVC" },
      },
    ]);
    // Content has both a file path ref and a GitHub URL ref
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "See src/handler.ts and also github.com/acme/my-service/blob/main/src/handler.ts"
    );

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).not.toHaveBeenCalled();
  });
});
