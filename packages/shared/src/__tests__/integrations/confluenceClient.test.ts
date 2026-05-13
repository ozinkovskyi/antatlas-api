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

function installFetchMock() {
  calls.length = 0;
  globalThis.fetch = vi.fn(async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(mockResponse.body), { status: mockResponse.status });
  }) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
  installFetchMock();
  mockResponse = { status: 200, body: {} };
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

  it("returns {ok: true, version, title} on 200", async () => {
    mockResponse = {
      status: 200,
      body: { title: "API Reference", version: { number: 12 } },
    };
    const r = await getCurrentPageVersion("cloud-1", "page-1", "tok");
    expect(r).toEqual({ ok: true, version: 12, title: "API Reference" });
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

  it("sets status='draft' on the PUT body (never publishes directly)", async () => {
    mockResponse = {
      status: 200,
      body: { id: "page-1", title: "T", _links: { webui: "/x" } },
    };
    await updatePage("cloud-1", "page-1", "T", "<p>body</p>", 3, "tok");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body.status).toBe("draft");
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
});
