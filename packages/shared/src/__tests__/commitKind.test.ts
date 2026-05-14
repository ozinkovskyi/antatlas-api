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

  // P2.2 (2026-05-14) — filesChanged heuristic rescues unparseable
  // headlines whose intent is unambiguous from the file paths alone.
  // Spec target: rescue ~30% of "other" commits in real-world data
  // (most non-conventional messages from teams that don't enforce
  // the convention happen to touch single-category files).
  describe("filesChanged heuristic fallback (P2.2)", () => {
    it("returns 'docs' when ALL changed files are Markdown", () => {
      expect(parseCommitKind("Update README", ["README.md"])).toBe("docs");
      expect(parseCommitKind("WIP", ["docs/intro.md", "docs/api.mdx"])).toBe("docs");
    });

    it("returns 'test' when ALL changed files are tests", () => {
      expect(parseCommitKind("more coverage", ["src/foo.test.ts"])).toBe("test");
      expect(parseCommitKind("xx", ["__tests__/bar.ts", "tests/baz.spec.js"])).toBe("test");
      expect(parseCommitKind("y", ["pkg/internal/auth_test.go"])).toBe("test");
    });

    it("returns 'chore' when ALL changed files are dep manifests / lockfiles", () => {
      expect(parseCommitKind("bump", ["package.json", "pnpm-lock.yaml"])).toBe("chore");
      expect(parseCommitKind("update deps", ["Cargo.toml", "Cargo.lock"])).toBe("chore");
      expect(parseCommitKind("py reqs", ["requirements.txt"])).toBe("chore");
      expect(parseCommitKind("docker", ["Dockerfile", ".dockerignore"])).toBe("chore");
    });

    it("returns 'ci' when ALL changed files are CI configs", () => {
      expect(parseCommitKind("rebuild matrix", [".github/workflows/test.yml"])).toBe("ci");
      expect(parseCommitKind("xx", [".github/workflows/a.yml", ".circleci/config.yml"])).toBe("ci");
      expect(parseCommitKind("y", [".github/actions/setup/action.yml"])).toBe("ci");
    });

    it("returns null when filesChanged is MIXED (no single dominant category)", () => {
      // src + test → ambiguous (could be feat with tests, refactor with tests, …)
      expect(parseCommitKind("xx", ["src/foo.ts", "src/foo.test.ts"])).toBeNull();
      // docs + code → ambiguous
      expect(parseCommitKind("xx", ["README.md", "src/index.ts"])).toBeNull();
      // chore + ci → both low-impact but different kinds
      expect(parseCommitKind("xx", ["package.json", ".github/workflows/test.yml"])).toBeNull();
    });

    it("returns null when filesChanged is empty (no signal to act on)", () => {
      expect(parseCommitKind("WIP", [])).toBeNull();
      expect(parseCommitKind("WIP")).toBeNull(); // default arg
    });

    it("prefers the message regex over the heuristic when both would match", () => {
      // The message is conventional-shaped — that's authoritative.
      // The all-markdown filesChanged is not consulted.
      expect(parseCommitKind("feat: huge thing", ["README.md"])).toBe("feat");
    });

    it("does NOT misfire when the message says 'docs' colloquially but isn't conventional", () => {
      // 'docs update' (no colon) isn't conventional. Falls through to
      // filesChanged. With ALL .md → 'docs'. Net result: still correct.
      expect(parseCommitKind("docs update", ["README.md"])).toBe("docs");
    });

    it("ci wins over docs when files match both patterns (most-specific-first ordering)", () => {
      // Workflow YAML files don't match isDocsPath (no .md), so this
      // is mostly a tautology — but pins the ordering documented in
      // the source.
      expect(parseCommitKind("xx", [".github/workflows/release.yml"])).toBe("ci");
    });

    it("ci wins over docs on a REAL overlap: .github/workflows/foo.md", () => {
      // A markdown file inside .github/workflows/ matches BOTH isCiPath
      // (workflows path) AND isDocsPath (.md extension). The all-files
      // ordering is ci → docs → test → chore, so ci wins. Pins the
      // contract: if a workflow happens to be documented as .md, it
      // still classifies as ci, not docs.
      expect(parseCommitKind("xx", [".github/workflows/release-notes.md"])).toBe("ci");
    });

    it("ci wins on overlap WITH a non-overlapping ci sibling (every() must match cleanly)", () => {
      // [.github/workflows/x.md, .github/workflows/y.yml] —
      //   - both match isCiPath → every() = true → returns "ci"
      //   - only x.md matches isDocsPath → every() = false → not "docs"
      // So ci wins not by ordering but by being the ONLY all-match.
      expect(parseCommitKind("xx", [
        ".github/workflows/release-notes.md",
        ".github/workflows/build.yml",
      ])).toBe("ci");
    });

    it("matches file extensions case-insensitively (README.MD, Module.SPEC.TS, etc.)", () => {
      // Many real repos have inconsistent casing — README.md, README.MD,
      // README.Md all coexist in the wild. The /i flag on the regexes
      // handles this; pin the contract so a future refactor that drops
      // /i doesn't silently regress half the docs commits.
      expect(parseCommitKind("xx", ["README.MD"])).toBe("docs");
      expect(parseCommitKind("xx", ["docs/intro.Markdown"])).toBe("docs");
      expect(parseCommitKind("xx", ["src/foo.SPEC.TS"])).toBe("test");
    });

    // 2026-05-14 — extended after live telemetry surfaced 2 events
    // whose only file was `.github/CODEOWNERS` and parseCommitKind
    // returned null. Real-repo discovery: governance config files like
    // CODEOWNERS, .gitignore, .editorconfig, .prettierrc, .eslintrc
    // touch low-impact intent — team conventions tag them as `chore`.
    it("classifies `.github/CODEOWNERS` (and top-level `CODEOWNERS`) as chore", () => {
      expect(parseCommitKind("update codeowners", [".github/CODEOWNERS"])).toBe("chore");
      expect(parseCommitKind("xx", ["CODEOWNERS"])).toBe("chore");
    });

    it("classifies common project-governance dotfiles as chore", () => {
      expect(parseCommitKind("xx", [".gitignore"])).toBe("chore");
      expect(parseCommitKind("xx", [".gitattributes"])).toBe("chore");
      expect(parseCommitKind("xx", [".editorconfig"])).toBe("chore");
      expect(parseCommitKind("xx", [".npmrc"])).toBe("chore");
      expect(parseCommitKind("xx", [".nvmrc"])).toBe("chore");
    });

    it("classifies Prettier + ESLint config files as chore", () => {
      expect(parseCommitKind("xx", [".prettierrc"])).toBe("chore");
      expect(parseCommitKind("xx", [".prettierrc.json"])).toBe("chore");
      expect(parseCommitKind("xx", [".prettierrc.yml"])).toBe("chore");
      expect(parseCommitKind("xx", [".prettierignore"])).toBe("chore");
      expect(parseCommitKind("xx", [".eslintrc.json"])).toBe("chore");
      expect(parseCommitKind("xx", [".eslintignore"])).toBe("chore");
    });

    it("mixed governance + src still returns null (no false-positive)", () => {
      // `.gitignore` change paired with a real src file is ambiguous —
      // do NOT confidently classify either way.
      expect(parseCommitKind("xx", [".gitignore", "src/handler.ts"])).toBeNull();
    });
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
