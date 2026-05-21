import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  writeProposalDraftToConfluence,
  WriteProposalDraftRetryable,
  type ConfluenceWriter,
  type Logger,
  type WriteProposalDraftContext,
} from "../../jobs/writeProposalDraftToConfluence.js";

// F3 (F1) — orchestrator tests for the Confluence write-back worker.
// Every branch is covered with a focused fake so the audit-row contract
// + state-machine outcomes stay locked at code-review time.

interface FakeProposalRow {
  id: string;
  orgId: string;
  status: string;
  draftBody: string | null;
  docSource: { id: string; externalId: string; provider: string; title: string };
}

interface FakePageRow {
  id: string;
  docSourceId: string;
  lastUpdatedAt: Date;
}

class FakePrisma {
  proposalsById: Map<string, FakeProposalRow> = new Map();
  pagesByDocSourceId: Map<string, FakePageRow> = new Map();
  updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
  pageUpdates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
  audits: Array<Record<string, unknown>> = [];

  docUpdateProposal = {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = this.proposalsById.get(where.id);
      return row ?? null;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      this.updates.push({ where, data });
      const row = this.proposalsById.get(where.id);
      if (row) {
        const next = { ...row, ...data } as FakeProposalRow;
        this.proposalsById.set(where.id, next);
        return next;
      }
      return null;
    }),
  };

  // F3+ — added for post-publish freshness recompute. The success path
  // looks up the ConfluencePage by docSourceId and bumps lastUpdatedAt.
  confluencePage = {
    findFirst: vi.fn(
      async ({ where }: { where: { docSourceId: string }; select?: unknown }) => {
        const row = this.pagesByDocSourceId.get(where.docSourceId);
        return row ?? null;
      },
    ),
    update: vi.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        this.pageUpdates.push({ where, data });
        for (const row of this.pagesByDocSourceId.values()) {
          if (row.id === where.id) {
            Object.assign(row, data);
            return row;
          }
        }
        return null;
      },
    ),
  };

  sourceFetchAudit = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      this.audits.push(data);
      return data;
    }),
  };
}

class FakeConfluence implements ConfluenceWriter {
  getValidToken = vi.fn(async (_orgId: string) => ({
    token: "tok",
    cloudId: "cloud-1",
    siteUrl: "https://acme.atlassian.net",
  }));

  getCurrentPageVersion = vi.fn(async (_cloudId: string, _pageId: string, _token: string) => {
    return { ok: true as const, version: 5, title: "API Reference", pageStatus: "current" as const };
  });

  // A2.b — default: no existing draft revision. Individual tests
  // override via mockResolvedValueOnce({ exists: true }) when they want
  // to exercise the draft-blocked branch.
  getExistingDraftRevision = vi.fn(async (_cloudId: string, _pageId: string, _token: string) => {
    return { exists: false };
  });

  updatePage = vi.fn(async (
    _cloudId: string,
    pageId: string,
    title: string,
    _bodyHtml: string,
    _versionNumber: number,
    _token: string,
    _options?: { versionMessage?: string; throwOnError?: boolean },
  ) => {
    return {
      ok: true,
      status: 200,
      body: { id: pageId, title, _links: { webui: `/spaces/X/pages/${pageId}` } },
      errorBody: null,
    };
  });
}

function makeLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeProposal(over: Partial<FakeProposalRow> = {}): FakeProposalRow {
  return {
    id: "prop-1",
    orgId: "org-1",
    status: "applying",
    draftBody: "<p>drafted body</p>",
    docSource: { id: "ds-1", externalId: "page-1", provider: "confluence", title: "API" },
    ...over,
  };
}

function makeCtx(
  prisma: FakePrisma,
  confluence: FakeConfluence,
  overrides: Partial<WriteProposalDraftContext> = {},
): WriteProposalDraftContext {
  return {
    prisma: prisma as unknown as WriteProposalDraftContext["prisma"],
    confluence,
    now: () => new Date("2026-05-13T12:00:00Z"),
    logger: makeLogger(),
    // Default is a resolved no-op so existing tests don't need to
    // know about the new DI seam. Tests that care about the enqueue
    // pass `{ enqueueComputeFreshness: vi.fn().mockResolvedValue() }`
    // via `overrides` and assert against it directly.
    enqueueComputeFreshness: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("writeProposalDraftToConfluence — guard branches (F1)", () => {
  it("no-op when proposal not found", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "missing");
    expect(out.kind).toBe("noop-not-found");
    expect(prisma.docUpdateProposal.update).not.toHaveBeenCalled();
    expect(prisma.sourceFetchAudit.create).not.toHaveBeenCalled();
    expect(cf.updatePage).not.toHaveBeenCalled();
  });

  it("no-op when proposal status is not 'applying' (BullMQ retry idempotency)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal({ status: "applied" }));
    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");
    expect(out.kind).toBe("noop-not-applying");
    expect(prisma.docUpdateProposal.update).not.toHaveBeenCalled();
    expect(prisma.sourceFetchAudit.create).not.toHaveBeenCalled();
    expect(cf.updatePage).not.toHaveBeenCalled();
  });

  it("resets to open with applyError='no-draft-body' when applying row has no body", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal({ draftBody: null }));
    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");
    expect(out.kind).toBe("noop-no-draft");
    expect(prisma.updates[0]?.data).toEqual({
      status: "open",
      applyingAt: null,
      applyError: "no-draft-body",
    });
    expect(cf.updatePage).not.toHaveBeenCalled();
  });

  it("resets to open with applyError='unsupported-provider' when doc isn't confluence", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set(
      "prop-1",
      makeProposal({ docSource: { id: "ds-1", externalId: "x", provider: "markdown", title: "T" } }),
    );
    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");
    expect(out.kind).toBe("noop-no-connection");
    expect(prisma.updates[0]?.data).toEqual({
      status: "open",
      applyingAt: null,
      applyError: "unsupported-provider",
    });
    expect(cf.updatePage).not.toHaveBeenCalled();
  });
});

describe("writeProposalDraftToConfluence — happy path (F1)", () => {
  it("flips to applied + sets confluenceDraftLink on 200", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("applied");
    if (out.kind === "applied") {
      expect(out.confluenceDraftLink).toBe("https://acme.atlassian.net/wiki/spaces/X/pages/page-1");
    }
    expect(prisma.updates).toHaveLength(1);
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "applied",
      confluenceDraftLink: "https://acme.atlassian.net/wiki/spaces/X/pages/page-1",
      applyError: null,
    });
  });

  // F1 trust verify: every successful write writes a SourceFetchAudit row
  // with provider="confluence_write". Without it the trust message ("we
  // log every fetch + write") becomes a lie.
  it("writes a SourceFetchAudit row with provider='confluence_write' on success", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal({ draftBody: "<p>drafted</p>" }));

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(prisma.audits).toHaveLength(1);
    const audit = prisma.audits[0]!;
    expect(audit.provider).toBe("confluence_write");
    expect(audit.jobName).toBe("write-proposal-draft-to-confluence");
    expect(audit.jobId).toBe("prop-1");
    expect(audit.resource).toBe("page-1");
    expect(audit.result).toBe("ok");
    expect(audit.bytes).toBe("<p>drafted</p>".length);
    // Critical: no body bytes in the audit row.
    expect(audit).not.toHaveProperty("body");
    expect(audit).not.toHaveProperty("content");
  });

  it("passes versionMessage='Suggested by AntAtlas (proposal <id>)' to updatePage", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal());

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(cf.updatePage).toHaveBeenCalledTimes(1);
    const args = cf.updatePage.mock.calls[0]!;
    const options = args[6] as { versionMessage?: string; throwOnError?: boolean };
    expect(options.versionMessage).toBe("Suggested by AntAtlas (proposal prop-1)");
    expect(options.throwOnError).toBe(false);
  });

  // A2.b — superseded by the new "passes versionNumber=0" test above.
  // The published page's version (7 here) MUST NOT be passed to
  // updatePage anymore because draft revisions live in a parallel
  // version stream and must start at 1. Worker passes 0 always; the
  // +1 inside updatePage produces version=1 on the wire.
  it("ignores the published page's version number — always passes 0 to updatePage", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.getCurrentPageVersion.mockResolvedValueOnce({ ok: true, version: 7, title: "T", pageStatus: "current" });
    prisma.proposalsById.set("prop-1", makeProposal());

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(cf.updatePage).toHaveBeenCalled();
    const args = cf.updatePage.mock.calls[0]!;
    // updatePage signature is (cloudId, pageId, title, body, versionNumber, token, opts).
    expect(args[4]).toBe(0);
  });
});

describe("writeProposalDraftToConfluence — error branches (F1)", () => {
  it("404 from getCurrentPageVersion → superseded with applyError='target-deleted'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.getCurrentPageVersion.mockResolvedValueOnce({ ok: false, status: 404 });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("superseded");
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "superseded",
      applyError: "target-deleted",
    });
    expect(prisma.audits[0]?.errorMessage).toBe("target-deleted");
    // The actual PUT must not have been attempted.
    expect(cf.updatePage).not.toHaveBeenCalled();
  });

  it("404 from updatePage → superseded with applyError='target-deleted'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 404, body: null, errorBody: "deleted" });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("superseded");
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "superseded",
      applyError: "target-deleted",
    });
  });

  // F1 trust verify (critical): 409 retry-once-then-bail. Without this a
  // concurrent edit silently nukes the user's published changes.
  it("409 → refetch + retry once; second 409 → open + applyError='version-conflict'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage
      .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "conflict" })
      .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "conflict" });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("version-conflict");
    expect(cf.updatePage).toHaveBeenCalledTimes(2);
    expect(cf.getCurrentPageVersion).toHaveBeenCalledTimes(2);
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "open",
      applyError: "version-conflict",
    });
  });

  it("409 then 200 → applied (refetch+retry succeeds)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage
      .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "conflict" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { id: "page-1", title: "T", _links: { webui: "/spaces/X/pages/page-1" } },
        errorBody: null,
      });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("applied");
    expect(cf.updatePage).toHaveBeenCalledTimes(2);
  });

  it("401 → open + applyError='auth-failed'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 401, body: null, errorBody: "no" });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("auth-failed");
    expect(prisma.updates[0]?.data).toMatchObject({ status: "open", applyError: "auth-failed" });
  });

  it("403 → open + applyError='auth-failed' (insufficient scope)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 403, body: null, errorBody: "no" });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("auth-failed");
  });

  it("429 → open + applyError='rate-limited'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 429, body: null, errorBody: "rate" });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("rate-limited");
  });

  it("500 → throws WriteProposalDraftRetryable (BullMQ retries) + audit row written", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 500, body: null, errorBody: "boom" });
    prisma.proposalsById.set("prop-1", makeProposal());

    await expect(writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1")).rejects.toThrow(
      WriteProposalDraftRetryable,
    );
    expect(prisma.audits).toHaveLength(1);
    expect(prisma.audits[0]?.errorMessage).toMatch(/^server-error:500( \| body: boom)?$/);
    // Critically: status is NOT moved off `applying`. The reaper (B4) will
    // clean up if BullMQ exhausts retries; we don't want to drop to `open`
    // and let the UI prompt Retry while a BullMQ retry is queued.
    expect(prisma.updates).toHaveLength(0);
  });

  // T2 — 4xx client-error: malformed draft body (unbalanced XHTML / unknown
  // macro / sentinel residue). Retrying with the same body fails identically,
  // so we flip the row back to `open` and persist the rejected response
  // body to `applyErrorDetail` so the reviewer can triage WHAT Confluence
  // objected to. No throw — BullMQ should not retry.
  it("400 → open + applyError='validation-failed:400' + applyErrorDetail = response body", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    const errorBody = '{"errors":[{"title":"Invalid storage format"}]}';
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 400, body: null, errorBody });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("validation-failed:400");
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "open",
      applyingAt: null,
      applyError: "validation-failed:400",
      applyErrorDetail: errorBody,
    });
    expect(prisma.audits).toHaveLength(1);
    expect(prisma.audits[0]?.errorMessage).toMatch(/^validation-failed:400 \| body: /);
  });

  // A2.b — existing draft revision sitting on top of a published page.
  // The lifecycle gate doesn't catch this (pageStatus is still "current");
  // we need a separate probe. Without it, the PUT hits 400 "DRAFT pages
  // do not support multiple versions".
  it("existing draft revision (pageStatus='current' + draft probe = exists) → open + applyError='target-state-blocked:draft' + no PUT", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    // Default page-version mock returns pageStatus='current'; override
    // only the draft probe so we exercise the new gate.
    cf.getExistingDraftRevision.mockResolvedValueOnce({ exists: true });
    prisma.proposalsById.set("prop-1", makeProposal({ docSource: { id: "ds", externalId: "page-1343490", provider: "confluence", title: "T" } }));

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("target-state-blocked:draft");
    // Critical: no PUT attempted. Writing a second draft revision
    // would either fail or destroy the user's in-progress work.
    expect(cf.updatePage).not.toHaveBeenCalled();
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "open",
      applyingAt: null,
      applyError: "target-state-blocked:draft",
    });
    expect(prisma.updates[0]?.data.applyErrorDetail).toMatch(/^https:\/\/.*pageId=page-1343490$/);
  });

  // A2.b — pin the version=1 contract. The worker must pass 0 to
  // updatePage so the existing `+1` arithmetic produces version=1 on
  // the wire. Draft revisions live in a version stream parallel to
  // the published version; v2 requires the first draft be version 1
  // regardless of the published page's version.
  it("happy path: passes versionNumber=0 to updatePage (so +1 → version=1 reaches wire)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    // Mock the published page at version 7 — used to be the value the
    // worker incremented from. With A2.b it must be IGNORED for the
    // PUT's version field; the worker passes 0 unconditionally.
    cf.getCurrentPageVersion.mockResolvedValueOnce({
      ok: true,
      version: 7,
      title: "API Reference",
      pageStatus: "current",
    });
    prisma.proposalsById.set("prop-1", makeProposal());

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(cf.updatePage).toHaveBeenCalledTimes(1);
    // updatePage signature: (cloudId, pageId, title, bodyHtml, versionNumber, token, opts)
    const args = cf.updatePage.mock.calls[0]!;
    expect(args[4]).toBe(0);
  });

  // A2/A3 — target-state-blocked: detect Confluence-side state BEFORE the
  // PUT. Three subvariants share the same shape; loop through them so a
  // future state (e.g. "current-stub") would be a one-line addition.
  for (const blockingState of ["draft", "archived", "trashed"] as const) {
    it(`getCurrentPageVersion pageStatus='${blockingState}' → open + applyError='target-state-blocked:${blockingState}' + deep-link in detail, no PUT attempted`, async () => {
      const prisma = new FakePrisma();
      const cf = new FakeConfluence();
      cf.getCurrentPageVersion.mockResolvedValueOnce({
        ok: true,
        version: 1,
        title: "T",
        pageStatus: blockingState,
      });
      prisma.proposalsById.set("prop-1", makeProposal({ docSource: { id: "ds", externalId: "page-1343490", provider: "confluence", title: "T" } }));

      const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

      expect(out.kind).toBe("open");
      if (out.kind === "open") expect(out.reason).toBe(`target-state-blocked:${blockingState}`);
      // The PUT must NOT have been attempted — we abort BEFORE mutating
      // Confluence state, otherwise an `archived` page might silently
      // resurface and a `draft` page would have its in-progress edit
      // destroyed.
      expect(cf.updatePage).not.toHaveBeenCalled();
      expect(prisma.updates[0]?.data).toMatchObject({
        status: "open",
        applyingAt: null,
        applyError: `target-state-blocked:${blockingState}`,
      });
      // applyErrorDetail must be a URL the reviewer can click straight
      // to the page in Confluence — the resolution path is human-in-loop.
      expect(prisma.updates[0]?.data.applyErrorDetail).toMatch(/^https:\/\/.*\/wiki\/pages\/viewpage\.action\?pageId=page-1343490$/);
      // Audit row written so operators tracking `confluence_write` errors
      // in SourceFetchAudit see this class.
      expect(prisma.audits).toHaveLength(1);
      expect(prisma.audits[0]?.errorMessage).toBe(`target-state-blocked:${blockingState}`);
    });
  }

  it("422 → open + applyError='validation-failed:422' + applyErrorDetail truncated to 8000 chars", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    const longBody = "x".repeat(10_000);
    cf.updatePage.mockResolvedValueOnce({ ok: false, status: 422, body: null, errorBody: longBody });
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("validation-failed:422");
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "open",
      applyError: "validation-failed:422",
    });
    // Truncation invariant — defense-in-depth against pathologically large
    // error bodies; the column is TEXT but we don't want to balloon a row.
    expect((prisma.updates[0]?.data.applyErrorDetail as string).length).toBe(8000);
  });

  it("getValidToken throws → open + applyError='auth-failed'", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.getValidToken.mockRejectedValueOnce(new Error("connection missing"));
    prisma.proposalsById.set("prop-1", makeProposal());

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("auth-failed");
    expect(prisma.updates[0]?.data).toMatchObject({
      status: "open",
      applyError: "auth-failed",
    });
    // Audit row still written so operators see the failed auth attempt.
    expect(prisma.audits).toHaveLength(1);
    expect(prisma.audits[0]?.errorMessage).toMatch(/connection missing/);
  });
});

describe("writeProposalDraftToConfluence — audit row contract (F1)", () => {
  it("audit row carries metadata only — never the body bytes", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    const sensitiveBody = "<p>SECRET-BUSINESS-PROCESS-XYZ</p>";
    prisma.proposalsById.set("prop-1", makeProposal({ draftBody: sensitiveBody }));

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(prisma.audits).toHaveLength(1);
    const audit = prisma.audits[0]!;
    // Sanity scan: no field on the audit row equals the body. We assert
    // on the values strictly because a future regression that inlines
    // the draft body into a comment field would slip a deny-list check.
    for (const [key, value] of Object.entries(audit)) {
      if (typeof value === "string") {
        expect(value, `audit field ${key} should not contain body bytes`).not.toContain("SECRET");
      }
    }
  });

  it("audit row is written on every branch (success, deleted, conflict, auth-failed, rate-limited)", async () => {
    const branches: Array<[string, () => FakeConfluence]> = [
      ["200", () => new FakeConfluence()],
      [
        "404",
        () => {
          const c = new FakeConfluence();
          c.updatePage.mockResolvedValueOnce({ ok: false, status: 404, body: null, errorBody: "" });
          return c;
        },
      ],
      [
        "409 twice",
        () => {
          const c = new FakeConfluence();
          c.updatePage
            .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "" })
            .mockResolvedValueOnce({ ok: false, status: 409, body: null, errorBody: "" });
          return c;
        },
      ],
      [
        "401",
        () => {
          const c = new FakeConfluence();
          c.updatePage.mockResolvedValueOnce({ ok: false, status: 401, body: null, errorBody: "" });
          return c;
        },
      ],
      [
        "429",
        () => {
          const c = new FakeConfluence();
          c.updatePage.mockResolvedValueOnce({ ok: false, status: 429, body: null, errorBody: "" });
          return c;
        },
      ],
    ];

    for (const [label, makeCf] of branches) {
      const prisma = new FakePrisma();
      const cf = makeCf();
      prisma.proposalsById.set("prop-1", makeProposal());
      await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");
      expect(prisma.audits.length, `branch ${label} should write an audit row`).toBe(1);
    }
  });
});

// F3+ — after-publish freshness recompute. When the write to Confluence
// succeeds, the worker MUST bump ConfluencePage.lastUpdatedAt and enqueue
// a targeted COMPUTE_FRESHNESS so the dashboard row clears within seconds.
// Without this, the row stays Critical/Stale until the next full Confluence
// ingest pulls the new version.when from Confluence — for an org-scale
// connection that's potentially hours.
describe("writeProposalDraftToConfluence — after-publish freshness recompute", () => {
  function seedAppliedReady(prisma: FakePrisma): void {
    prisma.proposalsById.set("prop-1", makeProposal());
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-04-07T11:00:00Z"), // stale; pre-publish
    });
  }

  it("bumps ConfluencePage.lastUpdatedAt to ctx.now() on a successful write", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedAppliedReady(prisma);

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(prisma.pageUpdates.length).toBe(1);
    expect(prisma.pageUpdates[0]!.where.id).toBe("page-internal-1");
    expect(prisma.pageUpdates[0]!.data.lastUpdatedAt).toEqual(
      new Date("2026-05-13T12:00:00Z"),
    );
  });

  it("enqueues COMPUTE_FRESHNESS with { orgId, pageIds: [internalId] } on success", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedAppliedReady(prisma);
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(enqueueComputeFreshness).toHaveBeenCalledTimes(1);
    expect(enqueueComputeFreshness).toHaveBeenCalledWith({
      orgId: "org-1",
      pageIds: ["page-internal-1"],
    });
  });

  it("returns 'applied' even when the recompute enqueue REJECTS (best-effort, never rolls back)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedAppliedReady(prisma);
    const enqueueComputeFreshness = vi
      .fn()
      .mockRejectedValue(new Error("redis blip"));

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(out.kind).toBe("applied");
    // Proposal stayed applied — apply succeeded, only the local
    // bookkeeping had an issue.
    const final = prisma.proposalsById.get("prop-1");
    expect(final?.status).toBe("applied");
  });

  it("when the ConfluencePage row is missing (orphan docSource), logs + returns applied without bumping/enqueueing", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal());
    // NO page seeded — findFirst returns null.
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness, logger }),
      "prop-1",
    );

    expect(out.kind).toBe("applied");
    expect(prisma.pageUpdates.length).toBe(0);
    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
    // The orphan case logs a warn so operators can investigate.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "prop-1", docSourceId: "ds-1" }),
      expect.stringContaining("no ConfluencePage linked"),
    );
  });

  it("does NOT bump lastUpdatedAt or enqueue when the write returns 'superseded' (target-deleted)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedAppliedReady(prisma);
    cf.getCurrentPageVersion.mockResolvedValueOnce({ ok: false, status: 404 });
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(out.kind).toBe("superseded");
    expect(prisma.pageUpdates.length).toBe(0);
    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
  });

  it("does NOT bump lastUpdatedAt or enqueue when the write returns 'open' (auth-failed)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedAppliedReady(prisma);
    cf.getValidToken.mockRejectedValueOnce(new Error("invalid_grant"));
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(out.kind).toBe("open");
    expect(prisma.pageUpdates.length).toBe(0);
    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
  });

  it("does NOT bump lastUpdatedAt or enqueue on the idempotency noop (proposal already 'applied')", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    // Pre-applied proposal — a BullMQ retry hits this branch.
    prisma.proposalsById.set("prop-1", makeProposal({ status: "applied" }));
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-05-13T12:00:00Z"),
    });
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(out.kind).toBe("noop-not-applying");
    // Critical: no duplicate recompute on retry. If we enqueued here a
    // BullMQ replay loop could mass-trigger compute-freshness.
    expect(prisma.pageUpdates.length).toBe(0);
    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
  });

  it("does NOT bump lastUpdatedAt or enqueue on the 'no-draft' noop (drafter abstained)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal({ draftBody: null }));
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-04-07T11:00:00Z"),
    });
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    const out = await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(out.kind).toBe("noop-no-draft");
    expect(prisma.pageUpdates.length).toBe(0);
    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
  });

  it("bumps + enqueues even when the page already has a recent lastUpdatedAt (re-stamp is harmless)", async () => {
    // Edge case: user clicked Approve twice in a row, second click
    // races the first's freshness write. We don't try to detect
    // "already updated"; we just re-stamp. The freshness algo is
    // idempotent against same-or-newer timestamps.
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    prisma.proposalsById.set("prop-1", makeProposal());
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      // Already fresh — stamped a moment ago.
      lastUpdatedAt: new Date("2026-05-13T11:59:00Z"),
    });
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(prisma.pageUpdates.length).toBe(1);
    expect(prisma.pageUpdates[0]!.data.lastUpdatedAt).toEqual(
      new Date("2026-05-13T12:00:00Z"),
    );
    expect(enqueueComputeFreshness).toHaveBeenCalledTimes(1);
  });
});
