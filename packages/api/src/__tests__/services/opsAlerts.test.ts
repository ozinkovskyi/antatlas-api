import { vi, describe, it, expect, beforeEach } from "vitest";

// `config.OPS_SLACK_WEBHOOK_URL` is read inside notifyDeploySkew. The
// real module reads it once at boot. To exercise both "set" and
// "unset" branches in the same suite we re-mock per test and use
// vi.resetModules() so the module-scope `lastSkewKey` resets too.
const mockFetch = vi.fn();

vi.stubGlobal("fetch", mockFetch);

async function loadModule(webhookUrl: string | undefined) {
  vi.resetModules();
  vi.doMock("../../config.js", () => ({
    config: {
      OPS_SLACK_WEBHOOK_URL: webhookUrl,
    },
  }));
  return await import("../../services/opsAlerts.js");
}

beforeEach(() => {
  mockFetch.mockReset();
  // Default: each fetch resolves successfully so the .catch in the
  // module doesn't fire spurious console.warn lines.
  mockFetch.mockResolvedValue({ ok: true });
});

describe("notifyDeploySkew — webhook gating", () => {
  it("is a NO-OP when OPS_SLACK_WEBHOOK_URL is unset", async () => {
    const mod = await loadModule(undefined);
    mod.notifyDeploySkew({
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date("2026-05-21T10:00:00Z"),
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("POSTs once when OPS_SLACK_WEBHOOK_URL is set", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    mod.notifyDeploySkew({
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date("2026-05-21T10:00:00Z"),
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://hooks.slack.com/test",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("notifyDeploySkew — payload shape", () => {
  it("includes both SHAs and observation timestamp in the Slack payload", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    const observedAt = new Date("2026-05-21T10:00:00Z");
    mod.notifyDeploySkew({ apiSha: "api1111", workerSha: "wkr2222", observedAt });

    const [, init] = mockFetch.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    // Top-level `text` is the fallback for Slack clients that don't
    // render blocks — must be self-contained.
    expect(body.text).toContain("api1111");
    expect(body.text).toContain("wkr2222");
    // Block content must also surface the SHAs (so the rich rendering
    // is not missing data the fallback has).
    const flat = JSON.stringify(body.blocks);
    expect(flat).toContain("api1111");
    expect(flat).toContain("wkr2222");
    expect(flat).toContain("2026-05-21T10:00:00.000Z");
  });

  it("sets Content-Type: application/json on the request", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    mod.notifyDeploySkew({
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date(),
    });
    const [, init] = mockFetch.mock.calls[0]!;
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
  });
});

describe("notifyDeploySkew — dedupe (single fire per episode)", () => {
  it("calls fetch ONCE when invoked repeatedly with the same (apiSha, workerSha) pair", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    const args = {
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date(),
    };
    mod.notifyDeploySkew(args);
    mod.notifyDeploySkew(args);
    mod.notifyDeploySkew(args);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("calls fetch AGAIN when the SHA pair changes (different episode signature)", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    mod.notifyDeploySkew({
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date(),
    });
    mod.notifyDeploySkew({
      apiSha: "api3333", // API hot-fixed mid-skew — new pair → new alert
      workerSha: "wkr2222",
      observedAt: new Date(),
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("dedupes by FULL pair — same apiSha + same workerSha must hit the dedupe", async () => {
    // Guards against an accidental refactor where dedupe is keyed on
    // only one side.
    const mod = await loadModule("https://hooks.slack.com/test");
    const observedAt = new Date();
    mod.notifyDeploySkew({ apiSha: "AAA", workerSha: "BBB", observedAt });
    mod.notifyDeploySkew({ apiSha: "AAA", workerSha: "BBB", observedAt });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("notifyDeploySkew — reset behavior", () => {
  it("resetDeploySkewDedupe() lets the SAME pair fire again", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    const args = {
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date(),
    };
    mod.notifyDeploySkew(args);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Episode closed (SHAs matched again) → reset.
    mod.resetDeploySkewDedupe();

    // Same pair seen again later — should fire (this is a fresh
    // episode, even though the pair string is identical).
    mod.notifyDeploySkew(args);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("resetDeploySkewDedupe() on a clean state is a no-op (no side effects)", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    expect(() => mod.resetDeploySkewDedupe()).not.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("notifyDeploySkew — fire-and-forget reliability", () => {
  it("does NOT throw when fetch rejects (network failure)", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    mockFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    // The .catch in opsAlerts.ts swallows the rejection — calling
    // code is an HTTP handler that must NEVER throw because the
    // Slack POST failed.
    expect(() =>
      mod.notifyDeploySkew({
        apiSha: "api1111",
        workerSha: "wkr2222",
        observedAt: new Date(),
      }),
    ).not.toThrow();
    // Let the microtask resolve so the .catch runs (no leak).
    await new Promise((r) => setImmediate(r));
  });

  it("does NOT throw when fetch resolves with a non-OK status (Slack returned 5xx)", async () => {
    const mod = await loadModule("https://hooks.slack.com/test");
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });

    expect(() =>
      mod.notifyDeploySkew({
        apiSha: "api1111",
        workerSha: "wkr2222",
        observedAt: new Date(),
      }),
    ).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });

  it("returns synchronously — does NOT await the Slack POST", async () => {
    // Slack can be slow / timing out. Callers must not be blocked.
    let resolved = false;
    mockFetch.mockImplementation(
      () =>
        new Promise((res) => {
          setTimeout(() => {
            resolved = true;
            res({ ok: true });
          }, 100);
        }),
    );
    const mod = await loadModule("https://hooks.slack.com/test");

    const before = Date.now();
    mod.notifyDeploySkew({
      apiSha: "api1111",
      workerSha: "wkr2222",
      observedAt: new Date(),
    });
    // Return time must be near-instant — orders of magnitude under
    // the 100 ms slack delay.
    expect(Date.now() - before).toBeLessThan(50);
    expect(resolved).toBe(false);
  });
});
