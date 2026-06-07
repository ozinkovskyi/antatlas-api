import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import { PassThrough } from "node:stream";
import pino from "pino";
import type { FastifyRequest } from "fastify";

import {
  observabilityPlugin,
  withParentRequestId,
} from "../../plugins/observability.js";
import { REDACT_PATHS } from "@antatlas/shared";

// ATL-014 — Integration test for the Fastify observability plugin.
// Boots a minimal Fastify instance with a sink stream so we can read
// exactly what pino emitted. The plugin's contract:
//   - generate a requestId on every request
//   - accept inbound X-Request-Id when well-formed; reject + regenerate
//     when malformed
//   - emit exactly one structured `request.completed` log line per
//     request with the canonical fields
//   - thread requestId into request.log via child binding

function buildApp() {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on("data", (b: Buffer) => chunks.push(b));
  const logger = pino(
    {
      level: "info",
      redact: { paths: [...REDACT_PATHS], censor: "[REDACTED]" },
    },
    sink,
  );
  // Fastify v5 — pre-instantiated logger goes through `loggerInstance`.
  const app = Fastify({ loggerInstance: logger });
  return {
    app,
    readLog: () => Buffer.concat(chunks).toString("utf8"),
  };
}

describe("observabilityPlugin — requestId generation + onResponse", () => {
  it("generates a requestId for an inbound request with no X-Request-Id header", async () => {
    const { app, readLog } = buildApp();
    await app.register(observabilityPlugin);
    let observedRequestId: string | undefined;
    app.get("/ping", async (request) => {
      observedRequestId = request.requestId;
      return { ok: true };
    });

    const res = await app.inject({ method: "GET", url: "/ping" });
    expect(res.statusCode).toBe(200);
    expect(observedRequestId).toMatch(/^req_[A-Za-z0-9_-]{16}$/);

    const out = readLog();
    expect(out).toContain('"msg":"request.completed"');
    expect(out).toContain(observedRequestId!);
    await app.close();
  });

  it("accepts a well-formed X-Request-Id header verbatim", async () => {
    const { app } = buildApp();
    await app.register(observabilityPlugin);
    let observedRequestId: string | undefined;
    app.get("/ping", async (request) => {
      observedRequestId = request.requestId;
      return { ok: true };
    });

    const res = await app.inject({
      method: "GET",
      url: "/ping",
      headers: { "x-request-id": "req_inbound_abc_xyz" },
    });
    expect(res.statusCode).toBe(200);
    expect(observedRequestId).toBe("req_inbound_abc_xyz");
    await app.close();
  });

  it("regenerates a fresh requestId when X-Request-Id is malformed (log injection guard)", async () => {
    const { app } = buildApp();
    await app.register(observabilityPlugin);
    let observedRequestId: string | undefined;
    app.get("/ping", async (request) => {
      observedRequestId = request.requestId;
      return { ok: true };
    });

    const res = await app.inject({
      method: "GET",
      url: "/ping",
      headers: { "x-request-id": "req_inject\nCRLF" },
    });
    expect(res.statusCode).toBe(200);
    expect(observedRequestId).toMatch(/^req_[A-Za-z0-9_-]{16}$/);
    expect(observedRequestId).not.toContain("CRLF");
    await app.close();
  });

  it("emits the canonical fields on the onResponse line", async () => {
    const { app, readLog } = buildApp();
    await app.register(observabilityPlugin);
    app.get("/orgs/me", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/orgs/me" });

    const out = readLog();
    // The onResponse line is JSON; verify each canonical field is present.
    expect(out).toContain('"method":"GET"');
    expect(out).toContain('"url":"/orgs/me"');
    expect(out).toContain('"statusCode":200');
    expect(out).toMatch(/"durationMs":\d+/);
    expect(out).toMatch(/"requestId":"req_[A-Za-z0-9_-]{16}"/);
    // orgId / userId default to null on routes that did not register
    // orgContext / authenticate hooks.
    expect(out).toContain('"orgId":null');
    expect(out).toContain('"userId":null');
    await app.close();
  });

  it("redacts the Authorization header from the onResponse log", async () => {
    const { app, readLog } = buildApp();
    await app.register(observabilityPlugin);
    app.get("/ping", async () => ({ ok: true }));

    await app.inject({
      method: "GET",
      url: "/ping",
      headers: { authorization: "Bearer secret-token-xyz" },
    });
    const out = readLog();
    // Fastify's default request serializer DOES NOT include headers
    // automatically on our log line; verify the request body shape
    // never carried the secret. (Belt-and-suspenders — even if a
    // future change adds headers to the line, redact catches it.)
    expect(out).not.toContain("secret-token-xyz");
    await app.close();
  });

  it("rebinds request.log so handlers see the requestId in their own log lines", async () => {
    const { app, readLog } = buildApp();
    await app.register(observabilityPlugin);
    app.get("/ping", async (request) => {
      request.log.info({ action: "ping.observed" }, "ping");
      return { ok: true };
    });

    await app.inject({ method: "GET", url: "/ping" });
    const out = readLog();
    // The ping handler's own log line must include the requestId
    // (via the child binding) — that's the whole observability story.
    const pingLines = out.split("\n").filter((l) => l.includes("ping.observed"));
    expect(pingLines.length).toBe(1);
    expect(pingLines[0]).toMatch(/"requestId":"req_[A-Za-z0-9_-]{16}"/);
    await app.close();
  });

  it("does NOT emit the requestId field on the unauth route's response status code (sanity)", async () => {
    // Negative test: the plugin must not interfere with the actual
    // HTTP response — it only adds observability. The endpoint's
    // status code + body should be unchanged.
    const { app } = buildApp();
    await app.register(observabilityPlugin);
    app.get("/ping", async () => ({ ok: true, payload: 42 }));

    const res = await app.inject({ method: "GET", url: "/ping" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, payload: 42 });
    await app.close();
  });
});

describe("withParentRequestId — BullMQ payload helper", () => {
  it("injects parentRequestId from the request into the payload", () => {
    const fakeRequest = { requestId: "req_abc12345xxxxxxx" } as FastifyRequest;
    const out = withParentRequestId({ orgId: "org-1" }, fakeRequest);
    expect(out).toEqual({ orgId: "org-1", parentRequestId: "req_abc12345xxxxxxx" });
  });

  it("returns the payload unchanged when no request is passed (worker self-enqueue)", () => {
    const out = withParentRequestId({ orgId: "org-1" });
    expect(out).toEqual({ orgId: "org-1" });
    expect("parentRequestId" in out).toBe(false);
  });

  it("preserves arbitrary payload fields (no schema lock-in)", () => {
    const fakeRequest = { requestId: "req_xxx12345xxxxxxx" } as FastifyRequest;
    const out = withParentRequestId(
      { orgId: "org-1", repoId: "repo-9", prNumber: 42 },
      fakeRequest,
    );
    expect(out).toEqual({
      orgId: "org-1",
      repoId: "repo-9",
      prNumber: 42,
      parentRequestId: "req_xxx12345xxxxxxx",
    });
  });
});
