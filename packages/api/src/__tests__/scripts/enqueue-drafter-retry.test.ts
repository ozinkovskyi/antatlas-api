import { describe, it, expect } from "vitest";
import {
  validateRetryRequest,
  type RetryCandidate,
} from "../../../scripts/enqueue-drafter-retry.js";

// Operator-script tests: pin the pre-flight exit-code contract so a future
// refactor can't silently re-fire the drafter against a proposal that's
// already been applied / superseded. The Prisma + Redis enqueue path in
// main() is exercised manually per the runbook; this file covers the gate.

function candidate(over: Partial<RetryCandidate> = {}): RetryCandidate {
  return {
    id: "e2841229-f009-48e0-a0bd-8df2796b4c37",
    orgId: "32a1d3f1-e683-40d7-8605-93ff3f0d3c20",
    status: "open",
    ...over,
  };
}

describe("validateRetryRequest", () => {
  it("returns ok with orgId when arg + status are valid", () => {
    const v = validateRetryRequest("proposal-id", candidate());
    expect(v).toEqual({ ok: true, orgId: "32a1d3f1-e683-40d7-8605-93ff3f0d3c20" });
  });

  it("exit-code 1 on missing CLI arg", () => {
    const v = validateRetryRequest(undefined, null);
    expect(v).toEqual({ ok: false, reason: "missing-arg", exitCode: 1 });
  });

  it("exit-code 1 on empty CLI arg (treated as missing)", () => {
    const v = validateRetryRequest("", null);
    expect(v).toEqual({ ok: false, reason: "missing-arg", exitCode: 1 });
  });

  it("exit-code 2 when proposal lookup returned null", () => {
    const v = validateRetryRequest("nonexistent-id", null);
    expect(v).toEqual({ ok: false, reason: "not-found", exitCode: 2 });
  });

  // The plan explicitly forbids re-enqueueing against non-open proposals:
  // re-firing the drafter on a `superseded` / `applying` / `applied` row
  // either re-does work that was already committed (cost waste) or, worse,
  // pushes a fresh `draftBody` over a row that's currently mid-write-back.
  // Each non-open status must hit exit-code 3.
  it.each(["applying", "applied", "superseded", "dismissed"] as const)(
    "exit-code 3 when status=%s (not 'open')",
    (status) => {
      const v = validateRetryRequest("proposal-id", candidate({ status }));
      expect(v).toEqual({ ok: false, reason: "wrong-status", exitCode: 3, status });
    },
  );

  it("preserves the observed status in the wrong-status verdict", () => {
    const v = validateRetryRequest("proposal-id", candidate({ status: "applied" }));
    if (v.ok) throw new Error("expected failure verdict");
    expect(v.reason).toBe("wrong-status");
    if (v.reason !== "wrong-status") throw new Error("narrowing");
    expect(v.status).toBe("applied");
  });

  it("treats missing-arg as higher priority than missing-proposal", () => {
    // If both signals fail, the most-actionable error (caller misused the
    // CLI) is what the user should see first.
    const v = validateRetryRequest(undefined, null);
    expect(v.ok).toBe(false);
    if (v.ok) throw new Error("narrowing");
    expect(v.reason).toBe("missing-arg");
  });
});
