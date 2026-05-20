import { describe, it, expect } from "vitest";
import { decide } from "@antatlas/shared";
import { fixtures } from "../../../eval/matching/fixtures.js";

// Regression test for the curated match-decision eval set.
//
// The standalone `pnpm eval:matching` harness runs the same fixtures and
// reports precision/recall, but it's not part of the default test
// pipeline — it has to be invoked manually. This file mirrors the
// fixtures through `pnpm test` so a weight tweak or threshold change
// that flips any fixture's verdict gets surfaced in CI rather than at
// the next manual eval run.

describe("match decision engine — curated eval fixtures", () => {
  it("ships with at least 10 fixtures (sanity check)", () => {
    // Guards against an accidental import/export break where the fixtures
    // array shrinks to a stub. Bump the floor whenever you add cases.
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
  });

  // Each fixture becomes its own test row so a failure points at the
  // specific case, not "the eval suite failed".
  for (const fixture of fixtures) {
    it(`fixture: ${fixture.name}`, () => {
      const decision = decide(fixture.signals);
      expect(decision.status).toBe(fixture.expectedStatus);
      if (fixture.expectedPrimaryRepoId) {
        expect(decision.primaryRepoId).toBe(fixture.expectedPrimaryRepoId);
      }
    });
  }
});
