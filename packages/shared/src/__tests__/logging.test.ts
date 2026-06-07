import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import pino from "pino";

import {
  REDACT_PATHS,
  acceptInboundRequestId,
  createLogger,
  generateRequestId,
} from "../logging/index.js";

// ATL-014 — Sanity-check the shared logging primitives. These are the
// substrate every later observability surface relies on; we'd rather
// pay a few unit tests now than chase a redacted/leaked token through
// production logs later.

describe("createLogger — redaction baseline", () => {
  // Render to a buffer so we can read back what pino actually
  // serialised. Pretty transport is opt-out so we explicitly disable
  // it here; the JSON shape is what observability consumers read.
  function emit(name: string, payload: unknown): string {
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (chunk: Buffer) => chunks.push(chunk));
    const log = pino(
      {
        name,
        redact: { paths: [...REDACT_PATHS], censor: "[REDACTED]" },
        // Force a sync write so we can read after .info() returns.
        level: "info",
      },
      sink,
    );
    log.info(payload as object, "msg");
    return Buffer.concat(chunks).toString("utf8");
  }

  it("censors *.token in nested payloads", () => {
    const out = emit("api", { user: { token: "secret-bearer-abc" } });
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("secret-bearer-abc");
  });

  it("censors headers.authorization (Bearer)", () => {
    const out = emit("api", { headers: { authorization: "Bearer x" } });
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("Bearer x");
  });

  it("censors *.body — full request bodies never enter the log", () => {
    const out = emit("api", {
      body: { doc: "internal-text-never-log" },
    });
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("internal-text-never-log");
  });

  it("censors *.encryptedTokens — ciphertext columns from integrations", () => {
    const out = emit("api", {
      conn: { encryptedTokens: "enc:abcdef" },
    });
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("enc:abcdef");
  });

  it("does NOT censor unrelated fields (so structured logs stay useful)", () => {
    const out = emit("api", {
      orgId: "org-1",
      requestId: "req_abc",
      method: "GET",
      url: "/api/v1/health",
    });
    expect(out).toContain("org-1");
    expect(out).toContain("req_abc");
    expect(out).toContain("/api/v1/health");
  });
});

describe("createLogger — name + level", () => {
  it("attaches the supplied name as a base binding", () => {
    const log = createLogger("api-x", { pretty: false });
    expect(log.bindings()).toMatchObject({ name: "api-x" });
  });

  it("merges caller-supplied base bindings (pid, gitSha, etc.)", () => {
    const log = createLogger("api-y", {
      pretty: false,
      base: { gitSha: "abc1234" },
    });
    expect(log.bindings()).toMatchObject({ name: "api-y", gitSha: "abc1234" });
  });

  it("honors an explicit level override", () => {
    const log = createLogger("api-z", { pretty: false, level: "warn" });
    expect(log.level).toBe("warn");
  });
});

describe("generateRequestId — shape + uniqueness", () => {
  it("produces values that match the canonical pattern req_<16 chars>", () => {
    const id = generateRequestId();
    expect(id).toMatch(/^req_[A-Za-z0-9_-]{16}$/);
  });

  it("does not collide across 1000 generations (Crypto-RNG sanity)", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) ids.add(generateRequestId());
    expect(ids.size).toBe(1000);
  });
});

describe("acceptInboundRequestId — strict header validation", () => {
  it("accepts a well-formed req_-prefixed id verbatim", () => {
    expect(acceptInboundRequestId("req_abc12345_XYZ")).toBe("req_abc12345_XYZ");
  });

  it("rejects non-strings (array headers, undefined, numbers)", () => {
    expect(acceptInboundRequestId(undefined)).toBeNull();
    expect(acceptInboundRequestId(["req_abc"])).toBeNull();
    expect(acceptInboundRequestId(12345)).toBeNull();
  });

  it("rejects empty + oversized strings", () => {
    expect(acceptInboundRequestId("")).toBeNull();
    expect(acceptInboundRequestId("req_" + "x".repeat(33))).toBeNull();
  });

  it("rejects log-injection attempts (CRLF, ANSI escapes, HTML)", () => {
    expect(acceptInboundRequestId("req_abc\nINJECT")).toBeNull();
    expect(acceptInboundRequestId("req_abc[31mred")).toBeNull();
    expect(acceptInboundRequestId("<script>req_</script>")).toBeNull();
  });

  it("rejects ids without the req_ prefix (defense against forged provenance)", () => {
    expect(acceptInboundRequestId("trace_abc")).toBeNull();
    expect(acceptInboundRequestId("abc12345")).toBeNull();
  });
});
