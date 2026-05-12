import { vi, describe, it, expect, beforeEach } from "vitest";

// Sprint item 20 — regression guard for the listPages query-param shape.
// First attempt was to pass `status=current,draft` so drafts came back. The
// live API rejects that with HTTP 400 — Atlassian's `BulkFetchAllowedPageStatus`
// enum is {ARCHIVED, CURRENT, DELETED, TRASHED}, no `draft`. Drafts must be
// retrieved one at a time via `/pages/{id}`. So the listPages URL MUST NOT
// carry a status filter (default = current), AND must never re-introduce
// `draft` — that broke every sync at the route boundary with a 400.

import { listPages } from "../../integrations/confluence.client.js";

describe("confluence.client — listPages URL contract", () => {
  let realFetch: typeof globalThis.fetch;
  let capturedUrls: string[];

  beforeEach(() => {
    realFetch = globalThis.fetch;
    capturedUrls = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input.toString();
      capturedUrls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [], _links: {} }),
      } as Response;
    }) as typeof fetch;
  });

  function restoreFetch() {
    globalThis.fetch = realFetch;
  }

  it("does NOT send `status=draft` (Confluence v2 rejects it with 400 — drafts are bulk-listing-invisible)", async () => {
    await listPages("cloud-x", "space-y", "tok");
    restoreFetch();

    expect(capturedUrls).toHaveLength(1);
    const url = new URL(capturedUrls[0]);
    // Either no status param at all (default = current) OR a value from
    // the allowed enum. Critical: must not contain `draft`.
    const status = url.searchParams.get("status");
    if (status !== null) {
      expect(status).not.toMatch(/draft/);
      // Belt-and-suspenders: validate against the documented allowed set.
      for (const v of status.split(",")) {
        expect(["ARCHIVED", "CURRENT", "DELETED", "TRASHED", "current", "archived", "deleted", "trashed"]).toContain(v.trim());
      }
    }
  });

  it("still sets `limit=250` and points at the correct space-scoped endpoint", async () => {
    await listPages("cloud-x", "space-y", "tok");
    restoreFetch();

    const url = new URL(capturedUrls[0]);
    expect(url.searchParams.get("limit")).toBe("250");
    expect(url.pathname).toBe("/ex/confluence/cloud-x/wiki/api/v2/spaces/space-y/pages");
  });

  it("preserves consistent query shape across paginated follow-ups (cursor propagates, status doesn't sneak in)", async () => {
    let calls = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input.toString();
      capturedUrls.push(url);
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [],
            _links: { next: "/ex/confluence/cloud-x/wiki/api/v2/spaces/space-y/pages?cursor=NEXT" },
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [], _links: {} }),
      } as Response;
    }) as typeof fetch;

    await listPages("cloud-x", "space-y", "tok");
    restoreFetch();

    expect(capturedUrls).toHaveLength(2);
    for (const u of capturedUrls) {
      const status = new URL(u).searchParams.get("status");
      if (status !== null) expect(status).not.toMatch(/draft/);
    }
    // Second call must carry the cursor (regression guard for pagination).
    expect(new URL(capturedUrls[1]).searchParams.get("cursor")).toBe("NEXT");
  });
});
