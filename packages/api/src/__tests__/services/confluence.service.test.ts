import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import {
  generateStateToken,
  generateAuthUrl,
  exchangeCodeForTokens,
  getCloudId,
  verifyConfluenceWebhookSignature,
} from "../../services/confluence.service.js";

describe("generateStateToken", () => {
  it("returns a 64-char hex string", () => {
    const token = generateStateToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns a different token each call", () => {
    expect(generateStateToken()).not.toBe(generateStateToken());
  });
});

describe("generateAuthUrl", () => {
  it("returns an Atlassian authorize URL with required params", () => {
    const url = generateAuthUrl("state-abc");
    expect(url).toContain("https://auth.atlassian.com/authorize");
    expect(url).toContain("client_id=confluence_client_id");
    expect(url).toContain("state=state-abc");
    expect(url).toContain("response_type=code");
    expect(url).toContain("prompt=consent");
    expect(url).toContain("offline_access");
  });

  it("includes required Confluence granular scopes", () => {
    const url = generateAuthUrl("x");
    // Granular scopes (switched from classic to support Confluence v2 API)
    expect(url).toContain("read%3Aspace%3Aconfluence");
    expect(url).toContain("read%3Apage%3Aconfluence");
    expect(url).toContain("search%3Aconfluence");
    expect(url).toContain("offline_access");
  });
});

describe("exchangeCodeForTokens", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  it("calls Atlassian token endpoint and returns tokens", async () => {
    const mockResponse = {
      access_token: "access123",
      refresh_token: "refresh456",
      expires_in: 3600,
    };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => mockResponse,
    } as Response);

    const result = await exchangeCodeForTokens("auth-code");
    expect(result.access_token).toBe("access123");
    expect(fetch).toHaveBeenCalledWith(
      "https://auth.atlassian.com/oauth/token",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("throws when the token endpoint returns an error", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => "invalid_grant",
    } as Response);

    await expect(exchangeCodeForTokens("bad-code")).rejects.toThrow("400");
  });
});

describe("getCloudId", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  it("returns the first Atlassian cloud resource", async () => {
    const mockResources = [
      { id: "cloud-123", name: "My Company", url: "https://mycompany.atlassian.net" },
    ];
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => mockResources,
    } as Response);

    const result = await getCloudId("token-abc");
    expect(result.id).toBe("cloud-123");
    expect(fetch).toHaveBeenCalledWith(
      "https://api.atlassian.com/oauth/token/accessible-resources",
      expect.objectContaining({ headers: { Authorization: "Bearer token-abc" } })
    );
  });

  it("throws when no resources are found", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    } as Response);

    await expect(getCloudId("token")).rejects.toThrow("No Atlassian cloud resources found");
  });

  it("throws when the request fails", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
    } as Response);

    await expect(getCloudId("bad-token")).rejects.toThrow("401");
  });
});

describe("verifyConfluenceWebhookSignature", () => {
  const secret = "test-confluence-secret";

  function sign(payload: string, key = secret): string {
    return "sha256=" + createHmac("sha256", key).update(payload).digest("hex");
  }

  it("returns true for a valid signature", () => {
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    expect(verifyConfluenceWebhookSignature(body, sign(body), secret)).toBe(true);
  });

  it("returns false when the secret is wrong", () => {
    const body = "{}";
    const sig = sign(body, "wrong-secret");
    expect(verifyConfluenceWebhookSignature(body, sig, secret)).toBe(false);
  });

  it("returns false when the body is tampered", () => {
    const original = "{}";
    const sig = sign(original);
    const tampered = `{"x":1}`;
    expect(verifyConfluenceWebhookSignature(tampered, sig, secret)).toBe(false);
  });

  it("returns false when the prefix is missing", () => {
    const body = "{}";
    const hexOnly = createHmac("sha256", secret).update(body).digest("hex");
    expect(verifyConfluenceWebhookSignature(body, hexOnly, secret)).toBe(false);
  });

  it("returns false when the header is undefined", () => {
    expect(verifyConfluenceWebhookSignature("{}", undefined, secret)).toBe(false);
  });

  it("returns false (does not throw) on length-mismatched signature", () => {
    expect(() => verifyConfluenceWebhookSignature("{}", "sha256=abc", secret)).not.toThrow();
    expect(verifyConfluenceWebhookSignature("{}", "sha256=abc", secret)).toBe(false);
  });
});
