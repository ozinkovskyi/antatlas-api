import { describe, it, expect, vi, beforeEach } from "vitest";

// Must mock before importing the module that creates a PrismaClient at module level
vi.mock("@prisma/client", () => {
  const mockPrisma = {
    confluencePage: { findMany: vi.fn() },
    freshnessScore: { deleteMany: vi.fn(), create: vi.fn() },
    confluenceConnection: { update: vi.fn().mockResolvedValue({}) },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: vi.fn(),
  SUMMARY_SYSTEM_PROMPT: "summarize",
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { callClaude } from "../../integrations/claude.client.js";
import { Queue } from "bullmq";
import { process } from "../../jobs/computeFreshness.js";
import type { Job } from "bullmq";
import type { ComputeFreshnessPayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: ComputeFreshnessPayload): Job<ComputeFreshnessPayload> {
  return { data } as Job<ComputeFreshnessPayload>;
}

describe("computeFreshness job", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("marks a page as fresh when code changed before doc", async () => {
    const now = new Date();
    const docDate = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000); // 1 day ago
    const codeDate = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000); // 5 days ago — before doc

    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-1",
        title: "Test Page",
        lastUpdatedAt: docDate,
        freshnessScores: [],
        docCodeRefs: [
          {
            file: {
              lastCommitDate: codeDate,
              lastCommitSha: "abc123",
              lastCommitAuthor: "alice",
              repo: { name: "my-repo" },
            },
          },
        ],
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "fresh", staleDays: 0 }),
      })
    );
    expect(Queue).not.toHaveBeenCalled();
  });

  it("marks a page as stale when code changed 45 days after doc", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-02-15T00:00:00Z"); // ~45 days later

    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-2",
        title: "Stale Page",
        lastUpdatedAt: docDate,
        freshnessScores: [],
        docCodeRefs: [
          {
            file: {
              lastCommitDate: codeDate,
              lastCommitSha: "sha456",
              lastCommitAuthor: "bob",
              repo: { name: "backend" },
            },
          },
        ],
      },
    ]);

    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("Code changed significantly");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "stale" }),
      })
    );
  });

  it("dispatches slack alert on score downgrade", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-04-30T00:00:00Z"); // 119 days → dead

    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-3",
        title: "Dead Page",
        lastUpdatedAt: docDate,
        freshnessScores: [{ score: "stale" }], // previously stale → now dead
        docCodeRefs: [
          {
            file: {
              lastCommitDate: codeDate,
              lastCommitSha: "sha789",
              lastCommitAuthor: "carol",
              repo: { name: "frontend" },
            },
          },
        ],
      },
    ]);

    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("Major overhaul");

    await process(makeJob({ orgId: "org-1" }));

    expect(Queue).toHaveBeenCalled();
    const queueInstance = (Queue as ReturnType<typeof vi.fn>).mock.results[0].value;
    expect(queueInstance.add).toHaveBeenCalledWith(
      "send-slack-alert",
      expect.objectContaining({ pageId: "page-3", previousScore: "stale", newScore: "dead" })
    );
  });

  it("skips LLM call for fresh pages", async () => {
    const docDate = new Date("2024-06-01T00:00:00Z");
    const codeDate = new Date("2024-06-03T00:00:00Z"); // 2 days → fresh

    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-4",
        title: "Fresh Page",
        lastUpdatedAt: docDate,
        freshnessScores: [],
        docCodeRefs: [
          {
            file: {
              lastCommitDate: codeDate,
              lastCommitSha: "shaabc",
              lastCommitAuthor: "dave",
              repo: { name: "api" },
            },
          },
        ],
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).not.toHaveBeenCalled();
  });

  it("treats page with no linked files as fresh", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "page-5",
        title: "Unlinked Page",
        lastUpdatedAt: new Date("2024-01-01"),
        freshnessScores: [],
        docCodeRefs: [],
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "fresh", staleDays: 0 }),
      })
    );
  });
});
