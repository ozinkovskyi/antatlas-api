import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    confluenceConnection: { update: vi.fn() },
    confluenceSpace: { upsert: vi.fn() },
    confluencePage: { findMany: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    docSource: { upsert: vi.fn() },
  };
  return { PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  listSpaces: vi.fn(),
  listPages: vi.fn(),
  getPageContent: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { getValidToken, listSpaces, listPages, getPageContent } from "../../integrations/confluence.client.js";
import { process } from "../../jobs/ingestConfluence.js";
import type { Job } from "bullmq";
import type { IngestConfluencePayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: IngestConfluencePayload): Job<IngestConfluencePayload> {
  return { data } as Job<IngestConfluencePayload>;
}

describe("ingestConfluence job — DocSource dual-write", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();

    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    (listSpaces as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "sp-1", key: "ENG", name: "Engineering", type: "global" },
    ]);
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-1",
        title: "Onboarding",
        status: "current",
        version: { number: 2, createdAt: "2026-04-20T00:00:00.000Z" },
        _links: { webui: "/spaces/ENG/pages/p-1/Onboarding" },
      },
    ]);
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("page body");

    (prisma.confluenceConnection.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.confluenceSpace.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-space-1",
      orgId: "org-1",
      confluenceSpaceId: "sp-1",
      key: "ENG",
      name: "Engineering",
    });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1",
      docSourceId: null,
      contentHash: "hash-1",
    });
    (prisma.docSource.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "ds-1" });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("upserts a DocSource per page with provider=confluence and external IDs from Confluence", async () => {
    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docSource.upsert).toHaveBeenCalledTimes(1);
    const call = (prisma.docSource.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];

    expect(call.where).toEqual({
      orgId_provider_externalId: {
        orgId: "org-1",
        provider: "confluence",
        externalId: "p-1",
      },
    });
    expect(call.create).toMatchObject({
      orgId: "org-1",
      provider: "confluence",
      externalId: "p-1",
      title: "Onboarding",
      url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/p-1/Onboarding",
      spaceId: "sp-1",
      spaceName: "Engineering",
      contentHash: "hash-1",
    });
    expect(call.create.lastModifiedAt).toEqual(new Date("2026-04-20T00:00:00.000Z"));
  });

  it("links the ConfluencePage to the DocSource when it is not yet linked", async () => {
    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.confluencePage.update).toHaveBeenCalledWith({
      where: { id: "db-page-1" },
      data: { docSourceId: "ds-1" },
    });
  });

  it("does not re-link the ConfluencePage when docSourceId already matches", async () => {
    (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1",
      docSourceId: "ds-1",
      contentHash: "hash-1",
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
  });

  it("does not block ingestion if DocSource upsert payload is later — page upsert still happens first", async () => {
    await process(makeJob({ orgId: "org-1" }));

    const pageUpsertOrder = (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const docSourceUpsertOrder = (prisma.docSource.upsert as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(pageUpsertOrder).toBeLessThan(docSourceUpsertOrder);
  });
});

describe("ingestConfluence — version-changed short-circuit (bug #1)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();

    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    (listSpaces as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "sp-1", key: "ENG", name: "Engineering", type: "global" },
    ]);
    (prisma.confluenceConnection.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (prisma.confluenceSpace.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-space-1",
      orgId: "org-1",
      confluenceSpaceId: "sp-1",
      key: "ENG",
      name: "Engineering",
    });
    (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1",
      docSourceId: "ds-1",
      contentHash: "hash-1",
    });
    (prisma.docSource.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "ds-1" });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("page body v2");
  });

  it("skips getPageContent when stored lastUpdatedAt >= upstream version createdAt (no version bump)", async () => {
    const VERSION_TS = "2026-04-20T00:00:00.000Z";
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-1",
        title: "Onboarding",
        status: "current",
        version: { number: 2, createdAt: VERSION_TS },
        _links: { webui: "/spaces/ENG/pages/p-1/Onboarding" },
      },
    ]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        confluencePageId: "p-1",
        contentHash: "hash-1",
        lastUpdatedAt: new Date(VERSION_TS),
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    // The previous always-true versionChanged would have called getPageContent
    // every run. After the fix, an unchanged version skips the fetch entirely.
    expect(getPageContent).not.toHaveBeenCalled();
  });

  it("fetches content when upstream version is strictly newer than stored", async () => {
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-1",
        title: "Onboarding",
        status: "current",
        version: { number: 3, createdAt: "2026-04-22T00:00:00.000Z" },
        _links: { webui: "/spaces/ENG/pages/p-1/Onboarding" },
      },
    ]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        confluencePageId: "p-1",
        contentHash: "hash-1",
        lastUpdatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(getPageContent).toHaveBeenCalledTimes(1);
  });

  it("fetches content for brand-new pages (no existing row)", async () => {
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-new",
        title: "Onboarding",
        status: "current",
        version: { number: 1, createdAt: "2026-04-20T00:00:00.000Z" },
        _links: { webui: "/spaces/ENG/pages/p-new/Onboarding" },
      },
    ]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    expect(getPageContent).toHaveBeenCalledTimes(1);
  });

  it("rethrows the original error even when the catch-block syncStage update fails (B5.5)", async () => {
    // If the connection row was deleted between job dispatch and execution,
    // the catch-block update throws RecordNotFound. Without the .catch(()=>{})
    // guard, that update-error would mask the original ingestion error in
    // BullMQ's failed-job log — and the operator would lose the actual cause.
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-1",
        title: "Onboarding",
        status: "current",
        version: { number: 1, createdAt: "2026-04-20T00:00:00.000Z" },
        _links: { webui: "/spaces/ENG/pages/p-1/Onboarding" },
      },
    ]);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (getPageContent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Confluence 503"));
    // The first update (syncStage="ingesting" at job start) succeeds; the
    // catch-block update fails as if the row was deleted mid-sync.
    let updateCallCount = 0;
    (prisma.confluenceConnection.update as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      updateCallCount++;
      if (updateCallCount === 1) return {};
      throw new Error("Record to update not found");
    });
    // Force the ingest itself to fail so the catch path runs.
    (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("ingest failed"));

    await expect(process(makeJob({ orgId: "org-1" }))).rejects.toThrow("ingest failed");
    // The catch-block update WAS attempted (so we know the guard ran), and the
    // RecordNotFound did not propagate — the original "ingest failed" did.
    expect(updateCallCount).toBe(2);
  });

  it("content-hash short-circuit: same hash after fetch suppresses content/contentHash columns from upsert", async () => {
    // Version DID change upstream, so we DO fetch — but the body turns out
    // identical. The fetched contentHash matches stored, so the upsert payload
    // must NOT include content/contentHash (locks in the dedup behavior).
    (listPages as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "p-1",
        title: "Onboarding",
        status: "current",
        version: { number: 3, createdAt: "2026-04-22T00:00:00.000Z" },
        _links: { webui: "/spaces/ENG/pages/p-1/Onboarding" },
      },
    ]);
    const sha = (await import("node:crypto")).createHash("sha256").update("page body v2").digest("hex");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        confluencePageId: "p-1",
        contentHash: sha,
        lastUpdatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(getPageContent).toHaveBeenCalledTimes(1);
    const upsertArg = (prisma.confluencePage.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      update: { content?: string; contentHash?: string };
    };
    // The previous round wrote these; this round skips since content is unchanged.
    expect(upsertArg.update.content).toBeUndefined();
    expect(upsertArg.update.contentHash).toBeUndefined();
  });
});
