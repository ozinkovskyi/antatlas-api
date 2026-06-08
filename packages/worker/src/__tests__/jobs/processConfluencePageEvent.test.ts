import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const mockPrisma = {
    confluencePage: { findFirst: vi.fn(), update: vi.fn() },
    sourceFetchAudit: { create: vi.fn().mockResolvedValue({}) },
  };
  return { PrismaClient: vi.fn(() => mockPrisma), Prisma: { InputJsonValue: undefined } };
});

vi.mock("../../integrations/confluence.client.js", () => ({
  getValidToken: vi.fn(),
  getPageContent: vi.fn(),
}));

const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
vi.mock("../../queues.js", () => ({
  llmQueue: { add: queueAdd },
}));

import { PrismaClient } from "@prisma/client";
import { getValidToken, getPageContent } from "../../integrations/confluence.client.js";
import { processConfluencePageEvent } from "../../jobs/processConfluencePageEvent.js";
import type { Job } from "bullmq";
import type { ProcessConfluencePageEventPayload, ConfluencePageEventType } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: ProcessConfluencePageEventPayload): Job<ProcessConfluencePageEventPayload> {
  return { id: "bullmq-1", data } as Job<ProcessConfluencePageEventPayload>;
}

describe("processConfluencePageEvent", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (getValidToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  });

  it("returns unknown_page when no row matches the (orgId, confluencePageId)", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const result = await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "ghost",
      eventType: "page_updated",
      occurredAt: 1,
    }));

    expect(result).toEqual({ updated: false, reason: "unknown_page" });
    expect(getPageContent).not.toHaveBeenCalled();
    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("page_removed: marks status=removed without re-fetching content", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });

    const result = await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_removed",
      occurredAt: 1735689600000,
    }));

    expect(result).toEqual({ updated: true });
    expect(getPageContent).not.toHaveBeenCalled();
    expect(prisma.confluencePage.update).toHaveBeenCalledWith({
      where: { id: "db-page-1" },
      data: { status: "removed", lastUpdatedAt: new Date(1735689600000) },
    });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("page_archived: marks status=archived without re-fetching content", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });

    await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_archived",
      occurredAt: 1,
    }));

    expect(prisma.confluencePage.update).toHaveBeenCalledWith({
      where: { id: "db-page-1" },
      data: { status: "archived", lastUpdatedAt: new Date(1) },
    });
  });

  it("page_updated: ephemerally fetches the body, recomputes fingerprint+hash, persists, and triggers a targeted relink", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue(`
      <h1>Onboarding</h1>
      <p>Visit <a href="https://docs.example.com">docs</a></p>
      <pre><code>npm install</code></pre>
    `);

    await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_updated",
      occurredAt: 1735689600000,
    }));

    expect(getPageContent).toHaveBeenCalledTimes(1);
    expect(getPageContent).toHaveBeenCalledWith("cloud-1", "p-1", "tok");
    expect(prisma.confluencePage.update).toHaveBeenCalledTimes(1);
    const updateArg = (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      where: { id: string };
      data: { contentHash?: string; structuralFingerprint?: { headings: string[] } };
    };
    expect(updateArg.where.id).toBe("db-page-1");
    expect(updateArg.data.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(updateArg.data.structuralFingerprint).toBeDefined();
    expect(updateArg.data.structuralFingerprint!.headings).toContain("Onboarding");

    // Targeted relink for this page only — preserves the side-channel
    // behaviour so an in-flight org-wide sync isn't disturbed.
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "link-docs-to-code",
      {
        orgId: "org-1",
        pageIds: ["db-page-1"],
        parentRequestId: null,
      },
      expect.objectContaining({ jobId: expect.stringContaining("linkDocs_org-1_") }),
    );
  });

  it("page_restored: also flips status back to current alongside the fingerprint update", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("<h1>x</h1>");

    await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_restored",
      occurredAt: 1,
    }));

    const updateArg = (prisma.confluencePage.update as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      data: { status?: string };
    };
    expect(updateArg.data.status).toBe("current");
  });

  it("returns fetch_failed when getPageContent throws — DB row is left untouched", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Confluence 503"));

    const result = await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_updated",
      occurredAt: 1,
    }));

    expect(result).toEqual({ updated: false, reason: "fetch_failed" });
    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("returns empty_body when Confluence returns an empty page", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("");

    const result = await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_updated",
      occurredAt: 1,
    }));

    expect(result).toEqual({ updated: false, reason: "empty_body" });
    expect(prisma.confluencePage.update).not.toHaveBeenCalled();
  });

  it("trust gate: a SourceFetchAudit row is written for every fetch attempt (via withEphemeralFetch)", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("<h1>ok</h1>");

    await processConfluencePageEvent(makeJob({
      orgId: "org-1",
      confluencePageId: "p-1",
      eventType: "page_updated",
      occurredAt: 1,
    }));

    expect(prisma.sourceFetchAudit.create).toHaveBeenCalled();
    const auditArg = (prisma.sourceFetchAudit.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      data: { provider: string; resource: string; retainedUntil: Date | null };
    };
    expect(auditArg.data.provider).toBe("confluence");
    expect(auditArg.data.resource).toBe("p-1");
    expect(auditArg.data.retainedUntil).toBeNull();
  });

  it("smoke test: every event type is dispatched without throwing", async () => {
    (prisma.confluencePage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "db-page-1", spaceId: "db-space-1",
    });
    (getPageContent as ReturnType<typeof vi.fn>).mockResolvedValue("<h1>x</h1>");

    const events: ConfluencePageEventType[] = [
      "page_created",
      "page_updated",
      "page_removed",
      "page_archived",
      "page_restored",
      "page_trashed",
    ];
    for (const eventType of events) {
      await expect(processConfluencePageEvent(makeJob({
        orgId: "org-1",
        confluencePageId: "p-1",
        eventType,
        occurredAt: 1,
      }))).resolves.toBeDefined();
    }
  });
});
