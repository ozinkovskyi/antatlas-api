import { describe, it, expect } from "vitest";
import { generateInstallUrl, verifyWebhookSignature } from "../../services/github.service.js";
import { createHmac } from "node:crypto";

// config.ts reads process.env at import time — setup.ts pre-populates it
// GITHUB_APP_NAME is "test-app", GITHUB_WEBHOOK_SECRET is "webhook_secret"

describe("generateInstallUrl", () => {
  it("returns a valid GitHub App install URL", () => {
    const url = generateInstallUrl("abc123");
    expect(url).toContain("github.com/apps/test-app/installations/new");
    expect(url).toContain("state=abc123");
  });

  it("preserves the state parameter value", () => {
    const url = generateInstallUrl("hello world & more");
    const stateParam = new URL(url).searchParams.get("state");
    expect(stateParam).toBe("hello world & more");
  });
});

describe("verifyWebhookSignature", () => {
  const secret = "webhook_secret";

  function sign(payload: string): string {
    return "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
  }

  it("returns true for a valid signature", () => {
    const payload = JSON.stringify({ action: "opened" });
    const sig = sign(payload);
    expect(verifyWebhookSignature(payload, sig)).toBe(true);
  });

  it("returns false for a wrong signature", () => {
    const payload = JSON.stringify({ action: "opened" });
    expect(verifyWebhookSignature(payload, "sha256=deadbeef")).toBe(false);
  });

  it("returns false if signature does not start with sha256=", () => {
    const payload = "{}";
    const badSig = createHmac("sha256", secret).update(payload).digest("hex");
    expect(verifyWebhookSignature(payload, badSig)).toBe(false);
  });

  it("returns false for empty signature", () => {
    expect(verifyWebhookSignature("{}", "")).toBe(false);
  });

  it("is timing-safe (different length strings return false, not throw)", () => {
    const payload = "{}";
    expect(() => verifyWebhookSignature(payload, "sha256=tooshort")).not.toThrow();
    expect(verifyWebhookSignature(payload, "sha256=tooshort")).toBe(false);
  });
});
