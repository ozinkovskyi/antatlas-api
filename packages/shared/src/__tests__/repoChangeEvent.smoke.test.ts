import { describe, it, expect } from "vitest";
import {
  ChangeEventSource,
  FileChangeKind,
  FileCategory,
} from "@prisma/client";

// P1.2a smoke test: lock the value sets of the three new enums.
//
// These enums feed deterministic decision rules in the freshness algorithm
// (see memory project_freshness_decision_logic.md §3 weights, §4 BREAKING_SET).
// Adding/removing/renaming values silently could break that reasoning —
// e.g. introducing a `chore` FileCategory would not be matched by any
// path-glob in PATH_GLOB_RULES (P1.2c.1) and would produce events with
// a category nothing knows how to weight.

describe("schema enum shape (P1.2a)", () => {
  it("ChangeEventSource has exactly { push, pr_merge, backfill }", () => {
    expect(new Set(Object.values(ChangeEventSource))).toEqual(
      new Set(["push", "pr_merge", "backfill"]),
    );
  });

  it("FileChangeKind has exactly { added, removed, modified, renamed }", () => {
    expect(new Set(Object.values(FileChangeKind))).toEqual(
      new Set(["added", "removed", "modified", "renamed"]),
    );
  });

  it("FileCategory has exactly the 7 categories used by classifyChange", () => {
    expect(new Set(Object.values(FileCategory))).toEqual(
      new Set(["api", "schema", "doc", "test", "config", "infra", "other"]),
    );
  });

  it("FileCategory includes every category referenced by the freshness weights table", () => {
    // Mirror the canonical CATEGORY_WEIGHTS keys from the design doc.
    // If a new category is added, the weight table must be updated too;
    // this test documents the coupling.
    const requiredCategories = ["api", "schema", "doc", "test", "config", "infra", "other"];
    for (const c of requiredCategories) {
      expect(Object.values(FileCategory)).toContain(c);
    }
  });
});
