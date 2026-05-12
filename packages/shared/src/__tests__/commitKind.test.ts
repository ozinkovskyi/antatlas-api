import { describe, expect, it } from "vitest";
import {
  parseCommitKind,
  commitKindMultiplier,
  truncateCommitHeadline,
  MAX_COMMIT_HEADLINE_LEN,
} from "../utils/commitKind.js";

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

describe("truncateCommitHeadline (S1.1)", () => {
  it("returns the trimmed first line for a normal message", () => {
    expect(truncateCommitHeadline("feat: add login")).toBe("feat: add login");
    expect(truncateCommitHeadline("  fix: trim  ")).toBe("fix: trim");
  });

  it("returns null for empty / missing input", () => {
    expect(truncateCommitHeadline(null)).toBeNull();
    expect(truncateCommitHeadline(undefined)).toBeNull();
    expect(truncateCommitHeadline("")).toBeNull();
  });

  it("returns null when the first line is whitespace-only", () => {
    expect(truncateCommitHeadline("   ")).toBeNull();
    expect(truncateCommitHeadline("\n\nbody-only")).toBeNull();
  });

  it("drops the body — only the first line is kept", () => {
    const msg = "feat: new endpoint\n\nLong description\nmore lines";
    expect(truncateCommitHeadline(msg)).toBe("feat: new endpoint");
  });

  it("truncates cleanly at MAX_COMMIT_HEADLINE_LEN", () => {
    const long = "x".repeat(MAX_COMMIT_HEADLINE_LEN + 50);
    const out = truncateCommitHeadline(long);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(MAX_COMMIT_HEADLINE_LEN);
    expect(out).toBe("x".repeat(MAX_COMMIT_HEADLINE_LEN));
  });

  it("preserves length when first line is exactly MAX_COMMIT_HEADLINE_LEN", () => {
    const boundary = "y".repeat(MAX_COMMIT_HEADLINE_LEN);
    expect(truncateCommitHeadline(boundary)).toBe(boundary);
  });

  it("trims surrounding whitespace before measuring length", () => {
    const padded = "  refactor: split   ";
    expect(truncateCommitHeadline(padded)).toBe("refactor: split");
  });
});
