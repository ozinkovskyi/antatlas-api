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
  // The fake models real Confluence semantics: `version` is shared state
  // — a successful updatePage increments it, and subsequent
  // getCurrentPageVersion calls observe the new value. This makes the
  // 2026-05-21 post-publish version-advance verification work naturally
  // in the default happy-path tests. Specific tests that want to
  // simulate "publish didn't advance" override updatePage to NOT
  // increment, or override getCurrentPageVersion directly.
  publishedVersion = 5;

  getValidToken = vi.fn(async (_orgId: string) => ({
    token: "tok",
    cloudId: "cloud-1",
    siteUrl: "https://acme.atlassian.net",
  }));

  getCurrentPageVersion = vi.fn(async (_cloudId: string, _pageId: string, _token: string) => {
    return {
      ok: true as const,
      version: this.publishedVersion,
      title: "API Reference",
      pageStatus: "current" as const,
    };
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
    // Successful publish: advance the version. Mirrors real Confluence
    // behavior where a `status: "current"` PUT bumps version.number.
    this.publishedVersion += 1;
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
      appliedByClerkUserId: null,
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
      appliedByClerkUserId: null,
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

  // 2026-05-21 — flipped from `0` to `versionResult.version`. The worker
  // now writes published revisions (status="current" inside updatePage)
  // instead of drafts. Confluence requires `published_version + 1` on
  // the wire for a published update; updatePage adds +1 internally, so
  // we pass the page's current version through unchanged.
  it("passes the published page's version through to updatePage (so +1 → published_version+1 on the wire)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.getCurrentPageVersion.mockResolvedValueOnce({ ok: true, version: 7, title: "T", pageStatus: "current" });
    prisma.proposalsById.set("prop-1", makeProposal());

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(cf.updatePage).toHaveBeenCalled();
    const args = cf.updatePage.mock.calls[0]!;
    // updatePage signature is (cloudId, pageId, title, body, versionNumber, token, opts).
    expect(args[4]).toBe(7);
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
      .mockImplementationOnce(async () => {
        // Simulate the real-Confluence side effect of the second PUT
        // (which Confluence treats as the actual publish): version
        // advances. Without this, the post-publish verification would
        // see no advance and flip the proposal back to open.
        cf.publishedVersion += 1;
        return {
          ok: true,
          status: 200,
          body: { id: "page-1", title: "T", _links: { webui: "/spaces/X/pages/page-1" } },
          errorBody: null,
        };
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

  // 2026-05-21 — flipped from passing `0` to passing the published
  // page's actual version. The worker now writes a PUBLISHED revision
  // (status="current"); Confluence v2 requires `published_version + 1`
  // on the wire and updatePage adds +1 internally, so passing
  // versionResult.version produces the correct number.
  it("happy path: passes versionResult.version to updatePage (so +1 → published_version+1 reaches wire)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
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
    expect(args[4]).toBe(7);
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

// 2026-05-21 — post-publish version-advance verification. The writeback
// MUST NOT trust Confluence's 200 alone — observed failure modes include
// worker on stale code writing drafts, Confluence routing PUTs to an
// existing draft, etc. After the PUT, we re-fetch the page and compare
// version.number. If it didn't advance, flip the proposal back to open.
describe("writeProposalDraftToConfluence — post-publish version-advance verification", () => {
  function seedReady(prisma: FakePrisma): void {
    prisma.proposalsById.set("prop-1", makeProposal());
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-04-07T11:00:00Z"),
    });
  }

  it("happy path: version advanced AFTER the PUT → proposal applied normally", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("applied");
    // updatePage was called once → publishedVersion incremented 5→6.
    expect(cf.publishedVersion).toBe(6);
    // getCurrentPageVersion called TWICE: once pre-PUT inside
    // attemptWrite, once post-PUT for verification.
    expect(cf.getCurrentPageVersion).toHaveBeenCalledTimes(2);
    // Proposal was marked applied.
    expect(prisma.proposalsById.get("prop-1")?.status).toBe("applied");
    // Page lastUpdatedAt bumped (the after-publish optimization fires).
    expect(prisma.pageUpdates.length).toBe(1);
  });

  it("publish-did-not-advance: version is SAME after PUT → flips proposal back to open + no bump", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    // Simulate "Confluence accepted the PUT but didn't actually publish"
    // — e.g. worker on stale code wrote a draft, or Confluence routed
    // the PUT to an existing draft. updatePage returns 200 but does NOT
    // advance publishedVersion.
    cf.updatePage.mockImplementationOnce(async (_cloudId, pageId, title) => {
      // NO publishedVersion bump.
      return {
        ok: true,
        status: 200,
        body: { id: pageId, title, _links: { webui: `/pages/resumedraft.action?draftId=${pageId}` } },
        errorBody: null,
      };
    });

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("publish-did-not-advance");

    // Proposal must NOT be marked applied.
    const final = prisma.proposalsById.get("prop-1");
    expect(final?.status).toBe("open");
    expect(final?.applyError).toBe("publish-did-not-advance");
    expect(final?.applyErrorDetail).toMatch(/draft revision/);

    // Page lastUpdatedAt must NOT be bumped — the publish didn't happen.
    expect(prisma.pageUpdates.length).toBe(0);

    // Audit row recorded with error result + descriptive errorMessage.
    expect(prisma.audits).toHaveLength(1);
    expect(prisma.audits[0]?.result).toBe("error");
    expect(String(prisma.audits[0]?.errorMessage)).toContain("publish-did-not-advance");
  });

  it("publish-did-not-advance: version went BACKWARDS (defensive) → same behavior as same-version", async () => {
    // Pathological: Confluence reports a smaller version after the PUT.
    // Should never happen, but `version > before` strictly catches it.
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockImplementationOnce(async (_cloudId, pageId, title) => {
      // Push the published version BACKWARDS to 4 (was 5 going in).
      cf.publishedVersion = 4;
      return {
        ok: true,
        status: 200,
        body: { id: pageId, title, _links: { webui: "/x" } },
        errorBody: null,
      };
    });

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("publish-did-not-advance");
    expect(prisma.pageUpdates.length).toBe(0);
  });

  it("verify-failed: post-PUT GET fails (network) → flips proposal to open with verify-failed error", async () => {
    // Ambiguous case: we don't know if the publish landed because we
    // can't read its current state. Treat as "didn't apply" — safer
    // to require the user to retry than to mark a maybe-failed publish
    // as applied.
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    // First call: pre-PUT version. Second call: simulate failure.
    cf.getCurrentPageVersion
      .mockResolvedValueOnce({ ok: true, version: 5, title: "T", pageStatus: "current" })
      .mockResolvedValueOnce({ ok: false, status: 503 });

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("verify-failed");

    const final = prisma.proposalsById.get("prop-1");
    expect(final?.applyError).toBe("verify-failed");
    expect(prisma.pageUpdates.length).toBe(0);

    expect(prisma.audits).toHaveLength(1);
    expect(prisma.audits[0]?.result).toBe("error");
    expect(String(prisma.audits[0]?.errorMessage)).toContain("verify-failed:503");
  });

  it("audit row captures BOTH versions in the errorMessage for ops debugging", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockImplementationOnce(async (_cloudId, pageId, title) => ({
      ok: true,
      status: 200,
      body: { id: pageId, title, _links: { webui: "/x" } },
      errorBody: null,
    }));

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    // Format: "publish-did-not-advance:from-5-to-5"
    expect(String(prisma.audits[0]?.errorMessage)).toMatch(/from-5-to-5/);
  });

  it("does NOT call enqueueComputeFreshness when the publish didn't advance", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockImplementationOnce(async (_cloudId, pageId, title) => ({
      ok: true,
      status: 200,
      body: { id: pageId, title, _links: { webui: "/x" } },
      errorBody: null,
    }));
    const enqueueComputeFreshness = vi.fn().mockResolvedValue(undefined);

    await writeProposalDraftToConfluence(
      makeCtx(prisma, cf, { enqueueComputeFreshness }),
      "prop-1",
    );

    expect(enqueueComputeFreshness).not.toHaveBeenCalled();
  });

  it("error branches (auth-failed / 4xx / 5xx) do NOT trigger a verification GET (existing paths untouched)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockResolvedValueOnce({
      ok: false,
      status: 401,
      body: null,
      errorBody: "no",
    });

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    // getCurrentPageVersion called ONCE (the pre-PUT one inside
    // attemptWrite). No verification GET — the PUT failed, nothing to
    // verify.
    expect(cf.getCurrentPageVersion).toHaveBeenCalledTimes(1);
  });
});

// Deeper assertions on the open branch — pinning every field the user
// (and the dashboard) will observe after a publish-did-not-advance or
// verify-failed event. These are the contract surfaces that other code
// reads (Review queue UI's error chip + retry button, audit downstream
// analytics, etc.).
describe("writeProposalDraftToConfluence — open-branch state contract", () => {
  function seedReady(prisma: FakePrisma): void {
    prisma.proposalsById.set("prop-1", makeProposal({ status: "applying" }));
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-04-07T11:00:00Z"),
    });
  }

  it("publish-did-not-advance: full DB state — status=open, applyingAt=null, applyError set, applyErrorDetail set", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockImplementationOnce(async (_cloudId, pageId, title) => ({
      ok: true,
      status: 200,
      body: { id: pageId, title, _links: { webui: "/x" } },
      errorBody: null,
    }));

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    const final = prisma.proposalsById.get("prop-1");
    expect(final?.status).toBe("open");
    expect((final as Record<string, unknown>).applyingAt).toBeNull();
    expect((final as Record<string, unknown>).applyError).toBe("publish-did-not-advance");
    expect((final as Record<string, unknown>).applyErrorDetail).toMatch(/draft revision/i);
    // No appliedAt or confluenceDraftLink — the publish didn't happen.
    expect((final as Record<string, unknown>).appliedAt).toBeUndefined();
    expect((final as Record<string, unknown>).confluenceDraftLink).toBeUndefined();
  });

  it("verify-failed: applyError='verify-failed' (NOT 'publish-did-not-advance') so the UI message differs", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.getCurrentPageVersion
      .mockResolvedValueOnce({ ok: true, version: 5, title: "T", pageStatus: "current" })
      .mockResolvedValueOnce({ ok: false, status: 503 });

    const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    // Outcome differentiates the two failure modes at the type level
    // so the runner can log + monitoring can alert on the right one.
    expect(out.kind).toBe("open");
    if (out.kind === "open") expect(out.reason).toBe("verify-failed");
    // applyError matches.
    expect(prisma.proposalsById.get("prop-1")?.applyError).toBe("verify-failed");
  });

  it("outcome.reason at the type level distinguishes the two failure modes for callers/runner", async () => {
    // Run BOTH scenarios in a single test and assert their outcomes
    // differ. Catches a regression where someone "unifies" the two
    // branches and loses the discriminant.
    const cases = [
      {
        label: "publish-did-not-advance",
        setupCf: (cf: FakeConfluence) => {
          cf.updatePage.mockImplementationOnce(async (_c, pageId, title) => ({
            ok: true,
            status: 200,
            body: { id: pageId, title, _links: { webui: "/x" } },
            errorBody: null,
          }));
        },
        expectedReason: "publish-did-not-advance" as const,
      },
      {
        label: "verify-failed",
        setupCf: (cf: FakeConfluence) => {
          cf.getCurrentPageVersion
            .mockResolvedValueOnce({ ok: true, version: 5, title: "T", pageStatus: "current" })
            .mockResolvedValueOnce({ ok: false, status: 503 });
        },
        expectedReason: "verify-failed" as const,
      },
    ];
    for (const c of cases) {
      const prisma = new FakePrisma();
      const cf = new FakeConfluence();
      seedReady(prisma);
      c.setupCf(cf);
      const out = await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");
      expect(out.kind, c.label).toBe("open");
      if (out.kind === "open") expect(out.reason, c.label).toBe(c.expectedReason);
    }
  });

  it("publish-did-not-advance leaves the existing applyErrorDetail surface ON (so the chip renders)", async () => {
    // The applyErrorDetail string is what the UI shows in the Review
    // queue's expandable error chip. It must be a complete, actionable
    // sentence — not a code identifier, not empty.
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    seedReady(prisma);
    cf.updatePage.mockImplementationOnce(async (_c, pageId, title) => ({
      ok: true,
      status: 200,
      body: { id: pageId, title, _links: { webui: "/x" } },
      errorBody: null,
    }));

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    const detail = (prisma.proposalsById.get("prop-1") as Record<string, unknown>).applyErrorDetail;
    expect(typeof detail).toBe("string");
    expect(String(detail).length).toBeGreaterThan(20);
    // Must NOT be a code identifier like "publish-did-not-advance".
    expect(String(detail)).not.toMatch(/^[a-z-]+$/);
    // Must guide the user to action.
    expect(String(detail)).toMatch(/(try|approve|resolve|draft)/i);
  });
});

// L2 retry contract: a previously-failed publish-did-not-advance
// proposal that's retried by the user should fully clear its error
// state on success. Otherwise the chip would persist and the user
// would think the retry didn't take.
describe("writeProposalDraftToConfluence — retry clears applyError on success", () => {
  it("a successful publish CLEARS applyError (so the Review-queue chip disappears)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    // Seed a proposal that previously failed verification.
    prisma.proposalsById.set("prop-1", {
      ...makeProposal({ status: "applying" }),
      // The fake proposal row doesn't carry applyError/applyErrorDetail
      // in its type — but the prisma update IS what we observe. Pinning
      // the data shape after the second pass: applyError must be null.
    });
    prisma.pagesByDocSourceId.set("ds-1", {
      id: "page-internal-1",
      docSourceId: "ds-1",
      lastUpdatedAt: new Date("2026-04-07T11:00:00Z"),
    });

    // updatePage uses the default fake → publishedVersion advances.
    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    // Find the prisma update call that flips status:applied — its data
    // payload must explicitly null applyError.
    const appliedUpdate = prisma.updates.find(
      (u) => (u.data as Record<string, unknown>).status === "applied",
    );
    expect(appliedUpdate).toBeDefined();
    expect((appliedUpdate!.data as Record<string, unknown>).applyError).toBeNull();
  });
});
