import { describe, it, expect } from "vitest";
import {
  parseArgs,
  summarizeForCriteria,
  computeAcceptRate,
  computeValidationFailureRate,
  evaluateCriteria,
  type TerminalProposalRow,
  type CriteriaInputs,
} from "../../../scripts/f3b-readiness.js";

// G2 — pure-function tests for the readiness scorer. The DB-fetching
// main() is exercised manually per the runbook; the scoring math is
// pinned here so threshold drift surfaces in CI.

function row(over: Partial<TerminalProposalRow> = {}): TerminalProposalRow {
  return {
    status: "applied",
    dismissedCategory: null,
    draftError: null,
    ...over,
  };
}

describe("parseArgs (G2)", () => {
  it("returns defaults when no flags are passed", () => {
    const args = parseArgs(["node", "f3b-readiness.ts"]);
    expect(args).toEqual({
      days: 30,
      acceptRateThreshold: 0.65,
      validationFailureThreshold: 0.1,
    });
  });

  it("parses --days, --accept-rate-threshold, --validation-failure-threshold", () => {
    const args = parseArgs([
      "node",
      "f3b-readiness.ts",
      "--days",
      "7",
      "--accept-rate-threshold",
      "0.75",
      "--validation-failure-threshold",
      "0.05",
    ]);
    expect(args.days).toBe(7);
    expect(args.acceptRateThreshold).toBe(0.75);
    expect(args.validationFailureThreshold).toBe(0.05);
  });

  it("rejects --days=0", () => {
    expect(() => parseArgs(["node", "f3b-readiness.ts", "--days", "0"])).toThrow(/days must be/i);
  });

  it("rejects --days non-numeric", () => {
    expect(() => parseArgs(["node", "f3b-readiness.ts", "--days", "abc"])).toThrow();
  });

  it("rejects --accept-rate-threshold outside [0,1]", () => {
    expect(() =>
      parseArgs(["node", "f3b-readiness.ts", "--accept-rate-threshold", "1.5"]),
    ).toThrow(/accept-rate-threshold/i);
  });

  it("rejects --validation-failure-threshold outside [0,1]", () => {
    expect(() =>
      parseArgs(["node", "f3b-readiness.ts", "--validation-failure-threshold", "-0.1"]),
    ).toThrow(/validation-failure-threshold/i);
  });
});

describe("summarizeForCriteria (G2)", () => {
  it("counts applied, accept-with-edits, rejected, and invalid-output abstains", () => {
    const rows = [
      row({ status: "applied" }),
      row({ status: "applied" }),
      row({ status: "dismissed", dismissedCategory: "wrong-scope" }),
      row({ status: "dismissed", dismissedCategory: "low-confidence" }),
      row({ status: "dismissed", dismissedCategory: "out-of-date" }),
      row({ status: "dismissed", dismissedCategory: "other" }),
      row({ status: "superseded", draftError: "invalid-output" }),
    ];
    const c = summarizeForCriteria(rows);
    expect(c.total).toBe(7);
    expect(c.applied).toBe(2);
    expect(c.dismissedAcceptedWithEdits).toBe(2); // wrong-scope + low-confidence
    expect(c.dismissedRejected).toBe(2); // out-of-date + other
    expect(c.invalidOutputAbstains).toBe(1);
  });

  it("treats dismissed with null category as a reject (conservative)", () => {
    const rows = [
      row({ status: "dismissed", dismissedCategory: null }),
      row({ status: "dismissed", dismissedCategory: null }),
    ];
    const c = summarizeForCriteria(rows);
    expect(c.dismissedRejected).toBe(2);
    expect(c.dismissedAcceptedWithEdits).toBe(0);
  });

  it("handles empty input (zero everything)", () => {
    const c = summarizeForCriteria([]);
    expect(c).toEqual({
      total: 0,
      applied: 0,
      dismissedRejected: 0,
      dismissedAcceptedWithEdits: 0,
      invalidOutputAbstains: 0,
      totalDraftRuns: 0,
    });
  });
});

describe("computeAcceptRate (G2)", () => {
  it("returns 0 on zero-denominator (no terminal rejects/accepts)", () => {
    const c = summarizeForCriteria([row({ status: "superseded" })]);
    expect(computeAcceptRate(c)).toBe(0);
  });

  it("computes (applied + accept-with-edits) / (denominator)", () => {
    const c: CriteriaInputs = {
      total: 10,
      applied: 5,
      dismissedAcceptedWithEdits: 2,
      dismissedRejected: 3,
      invalidOutputAbstains: 0,
      totalDraftRuns: 10,
    };
    expect(computeAcceptRate(c)).toBeCloseTo(0.7, 3); // (5+2)/(5+2+3) = 0.7
  });

  it("returns 1.0 when there are no rejects (only applied + accept-with-edits)", () => {
    const c: CriteriaInputs = {
      total: 4,
      applied: 3,
      dismissedAcceptedWithEdits: 1,
      dismissedRejected: 0,
      invalidOutputAbstains: 0,
      totalDraftRuns: 4,
    };
    expect(computeAcceptRate(c)).toBe(1);
  });

  it("returns 0 when only rejects (no acceptable outcomes)", () => {
    const c: CriteriaInputs = {
      total: 3,
      applied: 0,
      dismissedAcceptedWithEdits: 0,
      dismissedRejected: 3,
      invalidOutputAbstains: 0,
      totalDraftRuns: 3,
    };
    expect(computeAcceptRate(c)).toBe(0);
  });
});

describe("computeValidationFailureRate (G2)", () => {
  it("returns 0 when totalDraftRuns is 0", () => {
    expect(
      computeValidationFailureRate({
        total: 0,
        applied: 0,
        dismissedRejected: 0,
        dismissedAcceptedWithEdits: 0,
        invalidOutputAbstains: 0,
        totalDraftRuns: 0,
      }),
    ).toBe(0);
  });

  it("returns invalidOutputAbstains / totalDraftRuns", () => {
    expect(
      computeValidationFailureRate({
        total: 100,
        applied: 0,
        dismissedRejected: 0,
        dismissedAcceptedWithEdits: 0,
        invalidOutputAbstains: 7,
        totalDraftRuns: 100,
      }),
    ).toBe(0.07);
  });
});

describe("evaluateCriteria (G2)", () => {
  const args = { days: 30, acceptRateThreshold: 0.65, validationFailureThreshold: 0.1 };

  it("verdict GO when both criteria meet thresholds", () => {
    const c: CriteriaInputs = {
      total: 100,
      applied: 60,
      dismissedAcceptedWithEdits: 10,
      dismissedRejected: 30,
      invalidOutputAbstains: 5,
      totalDraftRuns: 100,
    };
    const v = evaluateCriteria(c, args);
    expect(v.acceptRate).toBeCloseTo(0.7, 3);
    expect(v.validationFailureRate).toBe(0.05);
    expect(v.acceptRateGo).toBe(true);
    expect(v.validationFailureGo).toBe(true);
    expect(v.go).toBe(true);
  });

  it("verdict NO-GO when accept-rate just below threshold", () => {
    const c: CriteriaInputs = {
      total: 10,
      applied: 6,
      dismissedAcceptedWithEdits: 0,
      dismissedRejected: 4, // accept-rate = 0.6
      invalidOutputAbstains: 0,
      totalDraftRuns: 10,
    };
    const v = evaluateCriteria(c, args);
    expect(v.acceptRateGo).toBe(false);
    expect(v.go).toBe(false);
  });

  it("verdict NO-GO when validation-failure rate exceeds threshold", () => {
    const c: CriteriaInputs = {
      total: 100,
      applied: 80,
      dismissedAcceptedWithEdits: 0,
      dismissedRejected: 20,
      invalidOutputAbstains: 11, // 11% > 10% threshold
      totalDraftRuns: 100,
    };
    const v = evaluateCriteria(c, args);
    expect(v.acceptRateGo).toBe(true);
    expect(v.validationFailureGo).toBe(false);
    expect(v.go).toBe(false);
  });

  // G2 trust verify: zero-data NO-GO. If there's no production traffic
  // yet, the verdict must be NO-GO — never default to "good" on empty.
  it("verdict NO-GO when there is no terminal data (empty window)", () => {
    const c: CriteriaInputs = {
      total: 0,
      applied: 0,
      dismissedRejected: 0,
      dismissedAcceptedWithEdits: 0,
      invalidOutputAbstains: 0,
      totalDraftRuns: 0,
    };
    const v = evaluateCriteria(c, args);
    expect(v.go).toBe(false);
    expect(v.acceptRateGo).toBe(false);
    expect(v.validationFailureGo).toBe(false);
  });
});
