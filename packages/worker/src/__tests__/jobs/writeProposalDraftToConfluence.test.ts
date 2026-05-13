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

class FakePrisma {
  proposalsById: Map<string, FakeProposalRow> = new Map();
  updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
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
    return { ok: true as const, version: 5, title: "API Reference" };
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

function makeCtx(prisma: FakePrisma, confluence: FakeConfluence): WriteProposalDraftContext {
  return {
    prisma: prisma as unknown as WriteProposalDraftContext["prisma"],
    confluence,
    now: () => new Date("2026-05-13T12:00:00Z"),
    logger: makeLogger(),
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

  it("uses the version+1 PUT pattern (version 5 → PUT version=5 + handler adds 1 internally)", async () => {
    const prisma = new FakePrisma();
    const cf = new FakeConfluence();
    cf.getCurrentPageVersion.mockResolvedValueOnce({ ok: true, version: 7, title: "T" });
    prisma.proposalsById.set("prop-1", makeProposal());

    await writeProposalDraftToConfluence(makeCtx(prisma, cf), "prop-1");

    expect(cf.updatePage).toHaveBeenCalled();
    // updatePage signature is (cloudId, pageId, title, body, versionNumber, token, opts).
    const args = cf.updatePage.mock.calls[0]!;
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
    expect(prisma.audits[0]?.errorMessage).toBe("server-error:500");
    // Critically: status is NOT moved off `applying`. The reaper (B4) will
    // clean up if BullMQ exhausts retries; we don't want to drop to `open`
    // and let the UI prompt Retry while a BullMQ retry is queued.
    expect(prisma.updates).toHaveLength(0);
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
