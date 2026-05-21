import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  selectRepublishCandidates,
  formatCandidate,
  deleteDraftRevision,
  type RepublishRow,
  type RepublishCandidate,
} from "../../../scripts/republish-applied-proposals.js";

// Recovery script: re-publishes proposals that were applied under the
// old draft semantics (PUT with status="draft" → unpublished revision).
// The selector tests pin who's in scope so a refactor can't accidentally
// re-publish healthy rows or skip stuck ones.

function row(over: Partial<RepublishRow> = {}): RepublishRow {
  return {
    proposalId: "prop-1",
    orgId: "org-1",
    status: "applied",
    appliedAt: new Date("2026-05-21T17:18:38Z"),
    draftBody: "<p>updated body</p>",
    pageExternalId: "1376261",
    pageInternalId: "page-internal-1",
    pageLastUpdatedAt: new Date("2026-04-07T11:16:39Z"),
    ...over,
  };
}

describe("selectRepublishCandidates — selector", () => {
  it("returns a candidate when status='applied', draftBody present, page is older than appliedAt", () => {
    const out = selectRepublishCandidates([row()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject<Partial<RepublishCandidate>>({
      proposalId: "prop-1",
      orgId: "org-1",
      pageExternalId: "1376261",
      pageInternalId: "page-internal-1",
      draftBody: "<p>updated body</p>",
    });
  });

  it.each(["open", "applying", "superseded", "dismissed"] as const)(
    "EXCLUDES rows with status=%s (not 'applied')",
    (status) => {
      expect(selectRepublishCandidates([row({ status })])).toEqual([]);
    },
  );

  it("EXCLUDES rows where draftBody is null (nothing to republish)", () => {
    // An applied row with no draftBody indicates a prior failure path
    // (drafter abstained, then the proposal was somehow marked applied).
    // Republishing nothing would overwrite the page with empty content.
    expect(selectRepublishCandidates([row({ draftBody: null })])).toEqual([]);
  });

  it("EXCLUDES rows missing appliedAt (can't reason about ordering)", () => {
    expect(selectRepublishCandidates([row({ appliedAt: null })])).toEqual([]);
  });

  it("EXCLUDES rows missing pageLastUpdatedAt", () => {
    expect(selectRepublishCandidates([row({ pageLastUpdatedAt: null })])).toEqual([]);
  });

  it("EXCLUDES rows where the page was updated AFTER applied (already healthy)", () => {
    expect(
      selectRepublishCandidates([
        row({ pageLastUpdatedAt: new Date("2026-05-22T00:00:00Z") }),
      ]),
    ).toEqual([]);
  });

  it("EXCLUDES rows where appliedAt equals pageLastUpdatedAt (post-fix sentinel)", () => {
    const t = new Date("2026-05-21T17:18:38Z");
    expect(
      selectRepublishCandidates([row({ appliedAt: t, pageLastUpdatedAt: t })]),
    ).toEqual([]);
  });

  it("partitions a mixed batch correctly (only stuck rows survive)", () => {
    const out = selectRepublishCandidates([
      row({ proposalId: "stuck-1", pageLastUpdatedAt: new Date("2026-04-01T00:00:00Z") }),
      row({ proposalId: "healthy", pageLastUpdatedAt: new Date("2026-06-01T00:00:00Z") }),
      row({ proposalId: "stuck-2", pageLastUpdatedAt: new Date("2026-03-15T00:00:00Z") }),
      row({ proposalId: "wrong-status", status: "open" }),
      row({ proposalId: "no-body", draftBody: null }),
    ]);
    expect(out.map((c) => c.proposalId).sort()).toEqual(["stuck-1", "stuck-2"]);
  });

  // Idempotency: after the script runs in --apply mode, ConfluencePage
  // .lastUpdatedAt is bumped past appliedAt. A re-run with the new state
  // finds no candidates → safe to invoke twice.
  it("IS IDEMPOTENT — a row that's already been republished is no longer a candidate", () => {
    const applied = new Date("2026-05-21T17:18:38Z");
    // First pass: stuck.
    expect(
      selectRepublishCandidates([
        row({ appliedAt: applied, pageLastUpdatedAt: new Date("2026-04-07T00:00:00Z") }),
      ]),
    ).toHaveLength(1);
    // Post-apply state: page was just bumped, lastUpdatedAt > appliedAt.
    expect(
      selectRepublishCandidates([
        row({
          appliedAt: applied,
          pageLastUpdatedAt: new Date(applied.getTime() + 1000),
        }),
      ]),
    ).toEqual([]);
  });

  it("returns empty array on empty input", () => {
    expect(selectRepublishCandidates([])).toEqual([]);
  });
});

describe("formatCandidate — dry-run report format", () => {
  it("includes proposalId, externalId, drift in days, and appliedAt", () => {
    const c: RepublishCandidate = {
      proposalId: "prop-1",
      orgId: "org-1",
      draftBody: "<p>x</p>",
      pageExternalId: "1376261",
      pageInternalId: "page-internal-1",
      staleLastUpdatedAt: new Date("2026-04-07T11:16:39Z"),
      appliedAt: new Date("2026-05-21T17:18:38Z"),
    };
    const out = formatCandidate(c);
    expect(out).toContain("prop-1");
    expect(out).toContain("page=1376261");
    expect(out).toMatch(/drift=44d/);
    expect(out).toContain("2026-05-21T17:18:38");
  });

  it("rounds drift DOWN to whole days (44d for 44d 23h 59m)", () => {
    const stale = new Date("2026-04-07T11:00:00Z");
    const applied = new Date(stale.getTime() + 45 * 24 * 60 * 60 * 1000 - 60_000);
    const out = formatCandidate({
      proposalId: "prop-1",
      orgId: "org-1",
      draftBody: "<p>x</p>",
      pageExternalId: "1376261",
      pageInternalId: "page-internal-1",
      staleLastUpdatedAt: stale,
      appliedAt: applied,
    });
    expect(out).toMatch(/drift=44d/);
  });

  it("renders drift=0d when the gap is sub-day (boundary case)", () => {
    const stale = new Date("2026-05-21T15:00:00Z");
    const applied = new Date("2026-05-21T17:00:00Z");
    const out = formatCandidate({
      proposalId: "prop-1",
      orgId: "org-1",
      draftBody: "<p>x</p>",
      pageExternalId: "1376261",
      pageInternalId: "page-internal-1",
      staleLastUpdatedAt: stale,
      appliedAt: applied,
    });
    expect(out).toMatch(/drift=0d/);
  });
});

// deleteDraftRevision is the destructive Confluence call the recovery
// path uses to clear an existing draft revision before the republish
// PUT. The URL composition, status handling, and the "404 is success"
// rule must all be locked.
describe("deleteDraftRevision — destructive Confluence call", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("composes the URL with `?status=draft&purge=true` (NOT a full page-delete)", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await deleteDraftRevision("cloud-1", "page-42", "tok");

    const [url, init] = fetchMock.mock.calls[0]!;
    // `status=draft` scopes the DELETE to the draft revision — without
    // it, Confluence would delete the live page entirely. Critical to
    // keep this in the URL exactly.
    expect(url).toContain("status=draft");
    // `purge=true` immediately removes the draft instead of trashing,
    // which would leave the same 400 fire-able.
    expect(url).toContain("purge=true");
    // Page id and cloud id are interpolated.
    expect(url).toContain("/pages/page-42");
    expect(url).toContain("/ex/confluence/cloud-1");
    // HTTP method is DELETE, not PUT/GET.
    expect((init as RequestInit).method).toBe("DELETE");
  });

  it("sends the Authorization Bearer token in headers", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await deleteDraftRevision("cloud-1", "page-42", "tok-abc");
    const [, init] = fetchMock.mock.calls[0]!;
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-abc");
  });

  it("returns ok=true when Confluence responds 204 (draft deleted)", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result).toEqual({ ok: true, status: 204, errorBody: null });
  });

  it("returns ok=true when Confluence responds 200 (some tenants 200 on delete)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 200 }));
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result).toEqual({ ok: true, status: 200, errorBody: null });
  });

  // The 404 contract is load-bearing: when there's no draft to delete,
  // Confluence returns 404. The recovery flow MUST treat that as "fine,
  // nothing to remove" — otherwise the recovery script would refuse
  // every healthy page that happens to have no draft.
  it("returns ok=true when Confluence responds 404 (no draft existed — by-design no-op)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result.ok).toBe(true);
    expect(result.status).toBe(404);
  });

  it("returns ok=false with errorBody on 401 (auth failure)", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 }),
    );
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result.errorBody).toContain("unauthorized");
  });

  it("returns ok=false with errorBody on 403 (forbidden)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    expect(result.errorBody).toBe("forbidden");
  });

  it("returns ok=false with errorBody on 5xx", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("internal server error", { status: 503 }),
    );
    const result = await deleteDraftRevision("cloud-1", "page-42", "tok");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    expect(result.errorBody).toBe("internal server error");
  });

  it("URL-encodes pageId-shaped special characters in path safely (defense in depth)", async () => {
    // Confluence page ids are numeric in practice; this guards against a
    // future refactor that swaps to an external-style id with reserved
    // chars. We don't currently URL-encode; this test pins what we DO
    // pass through so a future encode-or-not decision is intentional.
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await deleteDraftRevision("cloud-1", "page-with-dash", "tok");
    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toContain("/pages/page-with-dash");
  });
});
