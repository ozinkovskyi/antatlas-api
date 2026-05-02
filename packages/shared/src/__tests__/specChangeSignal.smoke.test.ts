import { describe, it, expect } from "vitest";
import { SpecChangeType } from "@prisma/client";
import {
  BREAKING_SPEC_CHANGES,
  isBreakingSpecChange,
} from "../index.js";

// P1.3a smoke test:
//  • Lock the SpecChangeType value set (drift breaks the freshness algo's
//    Filter 3 reasoning — see project_freshness_decision_logic.md §4).
//  • Lock BREAKING_SPEC_CHANGES as a strict subset of SpecChangeType.

describe("SpecChangeType enum", () => {
  it("has exactly the 10 expected values", () => {
    expect(new Set(Object.values(SpecChangeType))).toEqual(
      new Set([
        "endpoint_added",
        "endpoint_removed",
        "param_added",
        "param_removed",
        "param_required_added",
        "response_shape_changed",
        "schema_field_added",
        "schema_field_removed",
        "schema_field_type_changed",
        "auth_requirement_changed",
      ]),
    );
  });
});

describe("BREAKING_SPEC_CHANGES", () => {
  it("is exactly the documented breaking set", () => {
    expect(new Set(BREAKING_SPEC_CHANGES)).toEqual(
      new Set([
        "endpoint_removed",
        "param_required_added",
        "response_shape_changed",
        "auth_requirement_changed",
        "schema_field_type_changed",
      ]),
    );
  });

  it("is a strict subset of SpecChangeType (no orphan values)", () => {
    const allTypes = new Set(Object.values(SpecChangeType));
    for (const breaking of BREAKING_SPEC_CHANGES) {
      expect(allTypes.has(breaking)).toBe(true);
    }
  });

  it("explicitly excludes the additive (non-breaking) changes", () => {
    const breakingSet = new Set<string>(BREAKING_SPEC_CHANGES);
    expect(breakingSet.has("endpoint_added")).toBe(false);
    expect(breakingSet.has("param_added")).toBe(false);
    expect(breakingSet.has("schema_field_added")).toBe(false);
    expect(breakingSet.has("param_removed")).toBe(false);
  });
});

describe("isBreakingSpecChange", () => {
  it("returns true for known breaking types", () => {
    for (const t of BREAKING_SPEC_CHANGES) {
      expect(isBreakingSpecChange(t)).toBe(true);
    }
  });

  it("returns false for non-breaking types", () => {
    expect(isBreakingSpecChange("endpoint_added")).toBe(false);
    expect(isBreakingSpecChange("param_added")).toBe(false);
    expect(isBreakingSpecChange("schema_field_added")).toBe(false);
  });

  it("returns false for unknown strings", () => {
    expect(isBreakingSpecChange("not_a_real_change")).toBe(false);
    expect(isBreakingSpecChange("")).toBe(false);
  });
});
