// F3 — Round-trip integration test for the Approve → write-back flow.
//
// Demonstrates the F3b user-visible promise: when a stale proposal has a
// draft body and the user approves, the worker writes a draft revision
// to Confluence and the row flips to `applied` with a deep link.
//
// Real Postgres only. Confluence integration is mocked — the test stubs
// getValidToken + getCurrentPageVersion + updatePage so we don't hit a
// live Atlassian endpoint. The DB and BullMQ-shaped runner are real.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@antatlas/shared", async (importOriginal) => {
  const real = await importOriginal<typeof import("@antatlas/shared")>();
  return {
    ...real,
    // We stub these three. Everything else (Prisma helpers, types,
    // constants) flows through to the real module.
    getValidToken: vi.fn(),
    getCurrentPageVersion: vi.fn(),
    getExistingDraftRevision: vi.fn(async () => ({ exists: false })),
    updatePage: vi.fn(),
  };
});

import { PrismaClient } from "@prisma/client";
import {
  getValidToken,
  getCurrentPageVersion,
  getExistingDraftRevision,
  updatePage,
} from "@antatlas/shared";
import { writeProposalDraftToConfluence } from "../../jobs/writeProposalDraftToConfluence.js";

const FAKE_DB_URL = "postgresql://test:test@localhost:5432/test";
const SKIP = !process.env.DATABASE_URL || process.env.DATABASE_URL === FAKE_DB_URL;

const prisma = new PrismaClient();
const RUN_ID = `rt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let matchId: string;

beforeAll(async () => {
  if (SKIP) return;
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: "user-test" },
  });
  orgId = org.id;
  await prisma.confluenceConnection.create({
    data: {
      orgId,
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
      accessToken: "encrypted-stub",
      refreshToken: "encrypted-stub",
      tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopes: ["read:page:confluence", "write:page:confluence"],
    },
  });
  const repo = await prisma.repository.create({
    data: {
      orgId,
      githubRepoId: BigInt(Date.now()),
      name: `r-${RUN_ID}`,
      fullName: `o/r-${RUN_ID}`,
    },
  });
  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}`,
      title: "API Reference",
    },
  });
  docSourceId = ds.id;
  const m = await prisma.docCodeMatch.create({
    data: {
      orgId,
      docSourceId,
      repoId: repo.id,
      status: "auto_linked",
      docType: "service",
      score: 90,
    },
  });
  matchId = m.id;
});

afterAll(async () => {
  if (SKIP) {
    await prisma.$disconnect();
    return;
  }
  if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
  await prisma.$disconnect();
});

beforeEach(async () => {
  if (SKIP) return;
  vi.clearAllMocks();
  await prisma.docUpdateProposal.deleteMany({ where: { orgId } });
  await prisma.sourceFetchAudit.deleteMany({ where: { orgId } });
});

describe.skipIf(SKIP)("Approve → write-back round-trip (F3)", () => {
  it("happy path: stale + drafted + applying → write succeeds → applied + audit row", async () => {
    // Seed an `applying` proposal with a drafted body — the state the
    // API's POST /approve route leaves the row in.
    const draftBody = "<h2>Drafted</h2><p>Updated reference for endpoint X.</p>";
    const proposal = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        triggeringState: "stale",
        status: "applying",
        applyingAt: new Date(),
        draftBody,
        draftBodyHash: "sha256-mock",
        draftedAt: new Date(),
        draftSignalIds: ["sig-1"],
        draftEventIds: ["evt-1"],
        draftModel: "claude-sonnet-4-6",
      },
    });

    vi.mocked(getValidToken).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    // C5 — getCurrentPageVersion is called TWICE in the happy path:
    //   1. pre-write read → versionBeforePut (used as the optimistic-
    //      concurrency token on the PUT call)
    //   2. post-write verify → must show a bumped version, otherwise the
    //      writeback path interprets it as "publish did not advance" and
    //      rolls back to `open` (writeProposalDraftToConfluence.ts:253-292)
    // Mocking a single value made the verification false. Use Once-chain
    // so the second call returns the expected bump 3 → 4.
    vi.mocked(getCurrentPageVersion)
      .mockResolvedValueOnce({
        ok: true,
        version: 3,
        title: "API Reference",
        pageStatus: "current",
      })
      .mockResolvedValueOnce({
        ok: true,
        version: 4,
        title: "API Reference",
        pageStatus: "current",
      });
    vi.mocked(updatePage).mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        id: `ext-${RUN_ID}`,
        title: "API Reference",
        _links: { webui: `/spaces/X/pages/ext-${RUN_ID}` },
      },
      errorBody: null,
    });

    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const outcome = await writeProposalDraftToConfluence(
      {
        prisma,
        confluence: { getValidToken, getCurrentPageVersion, getExistingDraftRevision, updatePage },
        now: () => new Date(),
        logger,
      },
      proposal.id,
    );

    expect(outcome.kind).toBe("applied");
    if (outcome.kind === "applied") {
      expect(outcome.confluenceDraftLink).toContain("https://acme.atlassian.net/wiki");
    }

    // DB-side: proposal flipped, audit row landed.
    const final = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: proposal.id } });
    expect(final.status).toBe("applied");
    expect(final.appliedAt).not.toBeNull();
    expect(final.confluenceDraftLink).toContain("ext-");
    expect(final.applyError).toBeNull();

    const audits = await prisma.sourceFetchAudit.findMany({
      where: { orgId, jobName: "write-proposal-draft-to-confluence" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.provider).toBe("confluence_write");
    expect(audits[0]?.resource).toBe(`ext-${RUN_ID}`);
    expect(audits[0]?.result).toBe("ok");
    expect(audits[0]?.bytes).toBe(draftBody.length);
    // F3 trust verify: audit row carries metadata only — never body bytes.
    for (const value of Object.values(audits[0] ?? {})) {
      if (typeof value === "string") {
        expect(value).not.toContain("Updated reference for endpoint");
      }
    }
  });

  it("409 round-trip: refetch + retry succeeds → applied", async () => {
    const proposal = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        triggeringState: "stale",
        status: "applying",
        applyingAt: new Date(),
        draftBody: "<p>second-try draft</p>",
        draftBodyHash: "sha256-second",
        draftedAt: new Date(),
      },
    });

    vi.mocked(getValidToken).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    // C5 — 409 round-trip: getCurrentPageVersion is called THREE times:
    //   1. pre-write read v4 → first PUT (409 conflict, version stale)
    //   2. refetch v5 → second PUT (200 OK, versionBeforePut = 5)
    //   3. post-write verify → must show v6 (bumped) so verification
    //      passes and we land on `applied`. Without the third Once,
    //      `getCurrentPageVersion` returns undefined on the verify call.
    vi.mocked(getCurrentPageVersion)
      .mockResolvedValueOnce({
        ok: true,
        version: 4,
        title: "API Reference",
        pageStatus: "current",
      })
      .mockResolvedValueOnce({
        ok: true,
        version: 5,
        title: "API Reference",
        pageStatus: "current",
      })
      .mockResolvedValueOnce({
        ok: true,
        version: 6,
        title: "API Reference",
        pageStatus: "current",
      });
    vi.mocked(updatePage)
      .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "conflict" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: {
          id: `ext-${RUN_ID}`,
          title: "API Reference",
          _links: { webui: `/spaces/X/pages/ext-${RUN_ID}` },
        },
        errorBody: null,
      });

    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const outcome = await writeProposalDraftToConfluence(
      {
        prisma,
        confluence: { getValidToken, getCurrentPageVersion, getExistingDraftRevision, updatePage },
        now: () => new Date(),
        logger,
      },
      proposal.id,
    );

    expect(outcome.kind).toBe("applied");
    expect(vi.mocked(updatePage)).toHaveBeenCalledTimes(2);
    // C5 — 3 calls: pre-write read (409 → refetch), refetched read, post-write verify
    expect(vi.mocked(getCurrentPageVersion)).toHaveBeenCalledTimes(3);
    const final = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: proposal.id } });
    expect(final.status).toBe("applied");
  });

  it("404 from Confluence → proposal flipped to superseded + audit row written", async () => {
    const proposal = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        triggeringState: "stale",
        status: "applying",
        applyingAt: new Date(),
        draftBody: "<p>doomed</p>",
        draftBodyHash: "sha256-doom",
        draftedAt: new Date(),
      },
    });

    vi.mocked(getValidToken).mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    vi.mocked(getCurrentPageVersion).mockResolvedValue({ ok: false, status: 404 });

    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const outcome = await writeProposalDraftToConfluence(
      {
        prisma,
        confluence: { getValidToken, getCurrentPageVersion, getExistingDraftRevision, updatePage },
        now: () => new Date(),
        logger,
      },
      proposal.id,
    );

    expect(outcome.kind).toBe("superseded");
    const final = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: proposal.id } });
    expect(final.status).toBe("superseded");
    expect(final.applyError).toBe("target-deleted");

    const audits = await prisma.sourceFetchAudit.findMany({
      where: { orgId, jobName: "write-proposal-draft-to-confluence" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.result).toBe("error");
    expect(audits[0]?.errorMessage).toBe("target-deleted");
  });
});
