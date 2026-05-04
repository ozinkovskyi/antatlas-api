// Pure unit tests for the two trust gates. No Prisma — these helpers
// are predicates over the MatchStatus enum and shouldn't pull DB
// setup. Sibling integration coverage that hits Prisma lives in
// matchReview.test.ts (the `freshness eligibility gate` describe).

import { describe, it, expect } from "vitest";
import {
  FRESHNESS_ELIGIBLE_STATUSES,
  DISPLAY_TRUSTED_STATUSES,
  isFreshnessEligible,
  isDisplayTrusted,
} from "../matching/freshnessEligibility.js";

describe("FRESHNESS_ELIGIBLE_STATUSES (internal compute gate)", () => {
  it("contains exactly auto_linked + confirmed", () => {
    // The internal gate stays broad: computeFreshness, decideFreshness,
    // proposals, and the repo-badge derivation all key off this set.
    // Auto_linked counts because the engine has produced a usable link
    // that downstream computation can re-evaluate when status flips.
    expect([...FRESHNESS_ELIGIBLE_STATUSES].sort()).toEqual(
      ["auto_linked", "confirmed"].sort(),
    );
  });

  it("isFreshnessEligible returns true only for auto_linked + confirmed", () => {
    expect(isFreshnessEligible("auto_linked")).toBe(true);
    expect(isFreshnessEligible("confirmed")).toBe(true);
    expect(isFreshnessEligible("needs_review")).toBe(false);
    expect(isFreshnessEligible("unmapped")).toBe(false);
    expect(isFreshnessEligible("rejected")).toBe(false);
    expect(isFreshnessEligible("deferred")).toBe(false);
  });
});

describe("DISPLAY_TRUSTED_STATUSES (read-time display gate)", () => {
  it("contains only confirmed (auto_linked excluded)", () => {
    // The display gate is stricter: the freshness page, summary count,
    // and coverage-gaps "covered" filter only show data the user has
    // explicitly ratified. Auto_linked stays in the Review queue
    // (action-required) until Confirm.
    expect([...DISPLAY_TRUSTED_STATUSES]).toEqual(["confirmed"]);
  });

  it("isDisplayTrusted returns true only for confirmed", () => {
    expect(isDisplayTrusted("confirmed")).toBe(true);
    expect(isDisplayTrusted("auto_linked")).toBe(false);
    expect(isDisplayTrusted("needs_review")).toBe(false);
    expect(isDisplayTrusted("unmapped")).toBe(false);
    expect(isDisplayTrusted("rejected")).toBe(false);
    expect(isDisplayTrusted("deferred")).toBe(false);
  });

  it("DISPLAY_TRUSTED_STATUSES is a strict subset of FRESHNESS_ELIGIBLE_STATUSES", () => {
    // Invariant: anything we display to the user must also be
    // eligible for internal compute. The reverse isn't true
    // (auto_linked feeds compute but doesn't display).
    for (const s of DISPLAY_TRUSTED_STATUSES) {
      expect(FRESHNESS_ELIGIBLE_STATUSES).toContain(s);
    }
  });
});
