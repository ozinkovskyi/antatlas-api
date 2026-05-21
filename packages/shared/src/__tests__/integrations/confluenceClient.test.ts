import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  updatePage,
  getCurrentPageVersion,
} from "../../integrations/confluence.client.js";

// C1 + F1 — direct unit tests for the new confluence-client functions.
// We mock `globalThis.fetch` to assert on request shape (URL, method,
// JSON body) + response handling. Without these the F1 runbook claim
// "Suggested by AntAtlas (proposal X)" shows up in Confluence page
// history could regress silently — the integration test mocks
// `updatePage` so it never sees the raw HTTP body.

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

const calls: FetchCall[] = [];
let mockResponse: { status: number; body: unknown } = { status: 200, body: {} };
// B1 — for tests that need sequential responses (e.g. getPageMetadata
// fires two parallel fetches). When non-empty, each call shifts the
// head off the queue; once exhausted, falls back to `mockResponse`.
let mockResponses: { status: number; body: unknown }[] = [];

function installFetchMock() {
  calls.length = 0;
  globalThis.fetch = vi.fn(async (input, init) => {
    calls.push({ url: String(input), init });
    const r = mockResponses.length > 0 ? mockResponses.shift()! : mockResponse;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
  installFetchMock();
  mockResponse = { status: 200, body: {} };
  mockResponses = [];
});

describe("getCurrentPageVersion (C1)", () => {
  it("hits /wiki/api/v2/pages/<id>?body-format=storage with the bearer token", async () => {
    mockResponse = {
      status: 200,
      body: { title: "API Reference", version: { number: 7 } },
    };
    await getCurrentPageVersion("cloud-1", "page-1", "tok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.atlassian.com/ex/confluence/cloud-1/wiki/api/v2/pages/page-1?body-format=storage",
    );
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers.Accept).toBe("application/json");
  });

  it("returns {ok: true, version, title, pageStatus} on 200", async () => {
    mockResponse = {
      status: 200,
      body: { title: "API Reference", version: { number: 12 }, status: "current" },
    };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    expect(r).toEqual({ ok: true, version: 12, title: "API Reference", pageStatus: "current" });
  });

  // A1 — Confluence lifecycle states the worker can act on directly:
  // `archived` and `trashed`. The lifecycle "draft" status is NOT
  // surfaced here — a draft revision sitting on top of a current page
  // (which is what most "draft" failures actually are) is detected
  // separately via getExistingDraftRevision. The lifecycle-draft case
  // is extremely rare in practice, so we collapse it into "current"
  // and let the existing-draft probe handle the real draft scenario.
  it("surfaces pageStatus='archived' / 'trashed' verbatim", async () => {
    for (const state of ["archived", "trashed"] as const) {
      mockResponse = {
        status: 200,
        body: { title: "T", version: { number: 1 }, status: state },
      };
      const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
      expect(r).toEqual({ ok: true, version: 1, title: "T", pageStatus: state });
    }
  });

  // Lifecycle "draft" collapses to "current" (extremely rare in real
  // accounts; the actual draft-blocked case is the parallel
  // draft-revision stream handled by getExistingDraftRevision).
  it("maps lifecycle status='draft' to pageStatus='current' (handled by existing-draft probe instead)", async () => {
    mockResponse = {
      status: 200,
      body: { title: "T", version: { number: 1 }, status: "draft" },
    };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    if (!r.ok) throw new Error("expected ok");
    expect(r.pageStatus).toBe("current");
  });

  // Defense-in-depth: if Confluence ever returns a state we don't know
  // about, default to "current" so the existing 4xx classifier remains
  // the backstop. (We never want a future schema change to silently
  // grey out every Approve button.)
  it("defaults pageStatus to 'current' when the wire value is unknown / missing", async () => {
    mockResponse = {
      status: 200,
      body: { title: "T", version: { number: 1 }, status: "some-future-state" },
    };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    if (!r.ok) throw new Error("expected ok");
    expect(r.pageStatus).toBe("current");

    mockResponse = {
      status: 200,
      body: { title: "T", version: { number: 1 } }, // no status field at all
    };
    const r2 = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    if (!r2.ok) throw new Error("expected ok");
    expect(r2.pageStatus).toBe("current");
  });

  it("returns {ok: false, status: 404} when the page is gone", async () => {
    mockResponse = { status: 404, body: { error: "not found" } };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    expect(r).toEqual({ ok: false, status: 404 });
  });

  it("returns {ok: false, status: 401} on auth failure", async () => {
    mockResponse = { status: 401, body: { error: "unauthorized" } };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    expect(r).toEqual({ ok: false, status: 401 });
  });
});

describe("updatePage — request shape (F1)", () => {
  it("PUTs to /wiki/api/v2/pages/<id> with auth + content-type headers", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 3, "tok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.atlassian.com/ex/confluence/cloud-1/wiki/api/v2/pages/page-1",
    );
    expect(calls[0]!.init?.method).toBe("PUT");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("serializes version.number as the +1 increment", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 7, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.version.number).toBe(8);
  });

  // F1 trust verify: versionMessage MUST land in the PUT body. If a
  // future refactor drops it, the page-history label silently regresses
  // from "Suggested by AntAtlas (proposal X)" to a blank revision note.
  it("serializes versionMessage into body.version.message when provided", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 3, "tok", {
      versionMessage: "Suggested by AntAtlas (proposal prop-1)",
    });
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.version.message).toBe("Suggested by AntAtlas (proposal prop-1)");
  });

  it("does NOT include version.message when versionMessage is omitted", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 3, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.version).toEqual({ number: 4 });
    expect(body.version).not.toHaveProperty("message");
  });

  // 2026-05-21 — flipped from "draft" to "current". The previous draft
  // semantics caused the live Confluence page's `version.when` to never
  // advance, which made our dashboard re-flag the row as stale on every
  // sync after the user clicked Approve.
  it("sets status='current' on the PUT body (publishes directly, NOT a draft)", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 3, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.status).toBe("current");
  });

  it("encodes body as representation='storage' + value=bodyHtml", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<h2>x</h2>", 1, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.body).toEqual({ representation: "storage", value: "<h2>x</h2>" });
  });

  // Confluence's v2 PUT body schema requires both `id` and `title`
  // alongside the version + body fields. Pin them so a future refactor
  // can't accidentally drop them — Confluence would return a cryptic
  // 400 that's hard to debug without these tests catching it first.
  it("serializes id matching the pageId argument", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-special", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-special", "T", "<p>x</p>", 1, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.id).toBe("page-special");
  });

  it("serializes title matching the title argument", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "API Reference", "<p>x</p>", 1, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.title).toBe("API Reference");
  });

  it("sends Accept: application/json so Confluence returns JSON (not the legacy XML format)", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/json");
  });

  // 2026-05-21 regression guard: the body MUST NOT contain the legacy
  // status="draft" value anywhere. The flip from draft to current was
  // the load-bearing change to fix the dashboard-stuck-at-Critical bug;
  // a future revert would re-introduce the silent failure mode.
  it("does NOT include any 'draft' status anywhere in the PUT body (regression guard)", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok");
    const rawBody = String(calls[0]!.init?.body);
    // Allow "draft" to appear in unrelated test bodyHtml fixtures, but
    // not as a top-level JSON status field.
    const body = JSON.parse(rawBody);
    expect(body.status).not.toBe("draft");
  });
});

describe("updatePage — outcome handling (F1)", () => {
  it("returns {ok: true, status: 200, body} on success", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/spaces/X/pages/page-1" } },
    };
    const r = await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok");
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body?.id).toBe("page-1");
    expect(r.errorBody).toBeNull();
  });

  it("throws by default on non-OK (legacy callers stay safe)", async () => {
    mockResponse = { status: 404, body: { error: "gone" } };
    await expect(
      updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok"),
    ).rejects.toThrow(/Failed to update Confluence page page-1: 404/);
  });

  it("returns {ok:false, status, errorBody} when throwOnError=false (F1 caller)", async () => {
    mockResponse = { status: 409, body: { error: "conflict" } };
    const r = await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok", {
      throwOnError: false,
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(409);
    expect(r.errorBody).toContain("conflict");
    expect(r.body).toBeNull();
  });

  it("returns body=null + status=404 on a deleted page (throwOnError=false)", async () => {
    mockResponse = { status: 404, body: { error: "not found" } };
    const r = await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok", {
      throwOnError: false,
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
  });

  // The 4xx-throws branch was only covered for 404 above; pin the other
  // common ones to lock the contract end-to-end.
  it.each([401, 403, 409, 422])(
    "throws on HTTP %s when throwOnError is unset (default)",
    async (status) => {
      mockResponse = { status, body: { error: "x" } };
      await expect(
        updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok"),
      ).rejects.toThrow(`Failed to update Confluence page page-1: ${status}`);
    },
  );

  // 5xx must also surface to throw — BullMQ retries on a thrown error
  // but treats a clean { ok: false } as a terminal classifier. Pinning
  // the default-throws contract for 5xx is what makes the worker's
  // retry mechanism actually trigger on transient outages.
  it("throws on 5xx by default (so the worker's BullMQ retries fire)", async () => {
    mockResponse = { status: 503, body: { error: "down" } };
    await expect(
      updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok"),
    ).rejects.toThrow(/503/);
  });

  it("returns { ok: false, status: 5xx } when throwOnError=false (caller opt-in)", async () => {
    mockResponse = { status: 503, body: { error: "down" } };
    const r = await updatePage("cloud-1", "page-1", "T", "<p>x</p>", 1, "tok", {
      throwOnError: false,
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(503);
    expect(r.body).toBeNull();
    expect(r.errorBody).toContain("down");
  });

  it("preserves the webui link returned by Confluence (load-bearing for the proposal's confluenceDraftLink)", async () => {
    mockResponse = {
      status: 200,
      body: {
        id: "page-42",
        title: "API Reference",
        _links: { webui: "/spaces/API/pages/42/API+Reference" },
      },
    };
    const r = await updatePage("cloud-1", "page-42", "T", "<p>x</p>", 1, "tok");
    expect(r.ok).toBe(true);
    expect(r.body?._links.webui).toBe("/spaces/API/pages/42/API+Reference");
  });
});

// B1 — `getPageMetadata` composes the two probes above. Drives the
// API's detail-panel `targetMeta` field which the frontend chip uses
// to pre-gate Approve clicks.
describe("getPageMetadata (B1)", () => {
  it("happy path: composes pageStatus + version (from page fetch) + hasExistingDraft (from draft probe)", async () => {
    // mockResponses is FIFO — first the page-fetch (no status field
    // returned → defaults to 'current'), then the draft probe (200 →
    // exists).
    mockResponses = [
      { status: 200, body: { title: "T", version: { number: 4 }, status: "current" } },
      { status: 200, body: { id: "page-1", status: "draft" } },
    ];
    const { getPageMetadata } = await import("../../integrations/confluence.client.js");
    const r = await getPageMetadata("cloud-1", "page-1", "tok");
    expect(r).toEqual({
      ok: true,
      pageStatus: "current",
      version: 4,
      lastEditedAt: null,
      hasExistingDraft: true,
    });
  });

  it("draft probe 404 → hasExistingDraft: false", async () => {
    mockResponses = [
      { status: 200, body: { title: "T", version: { number: 1 }, status: "current" } },
      { status: 404, body: { error: "not found" } },
    ];
    const { getPageMetadata } = await import("../../integrations/confluence.client.js");
    const r = await getPageMetadata("cloud-1", "page-1", "tok");
    if (!r.ok) throw new Error("expected ok");
    expect(r.hasExistingDraft).toBe(false);
  });

  it("page-fetch 404 → ok:false with the upstream HTTP status (page is gone)", async () => {
    mockResponses = [
      { status: 404, body: { error: "not found" } },
      // The draft probe still runs in parallel; its result is
      // ignored because the page-fetch failure short-circuits.
      { status: 200, body: { id: "page-1", status: "draft" } },
    ];
    const { getPageMetadata } = await import("../../integrations/confluence.client.js");
    const r = await getPageMetadata("cloud-1", "page-1", "tok");
    expect(r).toEqual({ ok: false, status: 404 });
  });

  it("archived lifecycle passthrough: pageStatus='archived' surfaced verbatim", async () => {
    mockResponses = [
      { status: 200, body: { title: "T", version: { number: 1 }, status: "archived" } },
      { status: 404, body: { error: "not found" } },
    ];
    const { getPageMetadata } = await import("../../integrations/confluence.client.js");
    const r = await getPageMetadata("cloud-1", "page-1", "tok");
    if (!r.ok) throw new Error("expected ok");
    expect(r.pageStatus).toBe("archived");
    expect(r.hasExistingDraft).toBe(false);
  });
});

// A2.b — existing draft revision detection. Probes the v2 endpoint
// `/wiki/api/v2/pages/{id}?status=draft`. 200 means a draft sits on
// top of the published page; 404 means there's no draft. Anything
// else is treated conservatively as "no draft" so the worker falls
// through to its existing 4xx classifier rather than adding a new
// false-positive block surface.
describe("getExistingDraftRevision (A2.b)", () => {
  it("returns {exists: true} on 200 (a draft revision sits on top of the page)", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", status: "draft" },
    };
    const { getExistingDraftRevision } = await import("../../integrations/confluence.client.js");
    const r = await getExistingDraftRevision("cloud-1", "page-1", "tok");
    expect(r).toEqual({ exists: true });
    // Hits the correct endpoint with the ?status=draft query.
    expect(calls[calls.length - 1]!.url).toBe(
      "https://api.atlassian.com/ex/confluence/cloud-1/wiki/api/v2/pages/page-1?status=draft",
    );
  });

  it("returns {exists: false} on 404 (no draft)", async () => {
    mockResponse = { status: 404, body: { error: "not found" } };
    const { getExistingDraftRevision } = await import("../../integrations/confluence.client.js");
    const r = await getExistingDraftRevision("cloud-1", "page-1", "tok");
    expect(r).toEqual({ exists: false });
  });

  it("returns {exists: false} on unexpected HTTP status (conservative)", async () => {
    // 500 → don't introduce a new false-positive block. Let the worker
    // proceed and the 5xx classifier handle it.
    mockResponse = { status: 500, body: { error: "boom" } };
    const { getExistingDraftRevision } = await import("../../integrations/confluence.client.js");
    const r = await getExistingDraftRevision("cloud-1", "page-1", "tok");
    expect(r).toEqual({ exists: false });
  });
});
