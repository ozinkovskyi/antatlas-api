import { describe, expect, it } from "vitest";
import { parseCommitKind, commitKindMultiplier } from "../utils/commitKind.js";

describe("parseCommitKind", () => {
  it.each([
    ["feat: add login", "feat"],
    ["fix: handle null user", "fix"],
    ["refactor: split handler", "refactor"],
    ["chore: bump deps", "chore"],
    ["docs: add README", "docs"],
    ["style: reformat", "style"],
    ["test: add edge case", "test"],
    ["build: update tsconfig", "build"],
    ["ci: pin actions version", "ci"],
    ["perf: cache lookup", "perf"],
    ["revert: undo abc123", "revert"],
  ])("parses bare conventional prefix: %s → %s", (msg, expected) => {
    expect(parseCommitKind(msg)).toBe(expected);
  });

  it("parses scoped prefix", () => {
    expect(parseCommitKind("fix(auth): expired tokens")).toBe("fix");
    expect(parseCommitKind("refactor(payments): split routes")).toBe("refactor");
  });

  it("parses breaking-change marker", () => {
    expect(parseCommitKind("feat!: new API")).toBe("feat");
    expect(parseCommitKind("fix(api)!: signature change")).toBe("fix");
  });

  it("is case-insensitive on the prefix", () => {
    expect(parseCommitKind("FEAT: caps")).toBe("feat");
    expect(parseCommitKind("Fix: title-case")).toBe("fix");
  });

  it("returns null for unparseable headlines", () => {
    expect(parseCommitKind("WIP changes")).toBeNull();
    expect(parseCommitKind("Update file")).toBeNull();
    expect(parseCommitKind("")).toBeNull();
    expect(parseCommitKind(null)).toBeNull();
    expect(parseCommitKind(undefined)).toBeNull();
  });

  it("only reads the first line — body is ignored", () => {
    const multiline = "feat: new endpoint\n\nLong description goes here\nmore lines";
    expect(parseCommitKind(multiline)).toBe("feat");
  });

  it("ignores unknown prefixes that look conventional but aren't", () => {
    expect(parseCommitKind("hotfix: urgent")).toBeNull();
    expect(parseCommitKind("merge: branch")).toBeNull();
  });
});

describe("commitKindMultiplier", () => {
  it("returns 1.0 for high-impact kinds", () => {
    expect(commitKindMultiplier("feat")).toBe(1.0);
    expect(commitKindMultiplier("fix")).toBe(1.0);
    expect(commitKindMultiplier("perf")).toBe(1.0);
    expect(commitKindMultiplier("revert")).toBe(1.0);
  });

  it("returns 0.5 for low-impact kinds (refactor/chore/style/build/ci/docs/test)", () => {
    for (const k of ["refactor", "chore", "style", "build", "ci", "docs", "test"] as const) {
      expect(commitKindMultiplier(k)).toBe(0.5);
    }
  });

  it("returns 1.0 for unknown / null / undefined (neutral)", () => {
    expect(commitKindMultiplier(null)).toBe(1.0);
    expect(commitKindMultiplier(undefined)).toBe(1.0);
    expect(commitKindMultiplier("other")).toBe(1.0);
  });
});
