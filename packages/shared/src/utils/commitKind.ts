import type { CommitKind } from "../schemas/jobs/processPushEvent.schema.js";
// ATL-016 — CommitKind moved from types/jobs.ts to the Zod-schema source of truth.
// Re-export here so callers that import from utils/commitKind get the type too.
export type { CommitKind };

// P2.8 — parse the conventional-commit kind from a commit message
// headline only. The full message body is never read or returned.
//
// Recognized prefixes (case-insensitive, optional scope, optional `!`
// breaking marker, followed by `:`):
//   feat, fix, refactor, chore, docs, style, test, build, ci, perf, revert
//
// Anything else (or a missing prefix) returns `null` — the caller
// records "unparseable" and the freshness algorithm treats it as
// neutral (weight unchanged).
//
// Why not store more of the message: trust model. The headline alone
// is enough to classify intent (was this a bug fix? a refactor?) and
// drives the downweight; the body would be source-content adjacent.

const KIND_RE =
  /^(feat|fix|refactor|chore|docs|style|test|build|ci|perf|revert)(?:\([^)]*\))?(!)?:/i;

// P2.2 — when the headline has no conventional-commit prefix, we can
// still infer kind from the changed files. The premise: a commit that
// touches ONLY one category of files is overwhelmingly that category.
// We use ALL-files matching (not majority) because mixed commits are
// genuinely ambiguous — better to say `null` than to mis-classify.
//
// Order matters here only for clarity in the source — each pattern is
// tested against ALL paths and only matches if every path qualifies.
// Empty paths array means "we have no signal" → null.

/** docs: only Markdown files touched (README, ADRs, in-repo docs). */
function isDocsPath(p: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(p);
}
/** test: files conventionally inside a tests dir or with a test-suffix
 *  filename pattern. Covers JS/TS `.test.|.spec.`, Go `_test.go`, Python
 *  `test_*.py`, Rust `tests/*.rs`, and the common `__tests__/` dir
 *  variations. */
function isTestPath(p: string): boolean {
  if (/(^|\/)(__tests__|__test__|tests|test)(\/|$)/.test(p)) return true;
  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py|rs|java|rb)$/i.test(p)) return true;
  if (/(^|\/)[^/]+_test\.go$/i.test(p)) return true; // Go: foo_test.go
  if (/(^|\/)test_[^/]+\.py$/i.test(p)) return true; // Python: test_foo.py
  return false;
}
/** chore: dependency manifests + lockfiles + container build glue +
 *  project governance config (CODEOWNERS, .gitignore, .editorconfig,
 *  etc.). 2026-05-14 — extended after live telemetry surfaced 2 events
 *  whose only file was `.github/CODEOWNERS` and the original heuristic
 *  returned null. CODEOWNERS isn't CI (no workflow runs) and isn't deps
 *  (not a manifest); team convention is `chore: update codeowners`. */
function isChorePath(p: string): boolean {
  // Whole-path matches (some governance files live in subdirs).
  if (p === ".github/CODEOWNERS") return true;
  if (p === "CODEOWNERS") return true; // alternative top-level location

  // Basename matches.
  const base = p.split("/").pop() ?? "";
  return (
    // Dep manifests + lockfiles.
    base === "package.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "package-lock.json" ||
    base === "Cargo.toml" ||
    base === "Cargo.lock" ||
    base === "go.mod" ||
    base === "go.sum" ||
    base === "requirements.txt" ||
    base === "Pipfile" ||
    base === "Pipfile.lock" ||
    base === "Gemfile" ||
    base === "Gemfile.lock" ||
    // Container / build glue.
    base === "Dockerfile" ||
    base === ".dockerignore" ||
    /^Dockerfile\..+$/.test(base) ||
    // Project governance / repo-wide config.
    base === ".gitignore" ||
    base === ".gitattributes" ||
    base === ".editorconfig" ||
    base === ".npmrc" ||
    base === ".nvmrc" ||
    base === ".node-version" ||
    base === ".prettierrc" ||
    base === ".prettierrc.json" ||
    base === ".prettierrc.yml" ||
    base === ".prettierrc.yaml" ||
    base === ".prettierignore" ||
    base === ".eslintrc" ||
    base === ".eslintrc.json" ||
    base === ".eslintrc.yml" ||
    base === ".eslintrc.yaml" ||
    base === ".eslintignore"
  );
}
/** ci: GitHub Actions / CircleCI / GitLab CI / generic .ci dirs. */
function isCiPath(p: string): boolean {
  if (/^\.github\/workflows\//.test(p)) return true;
  if (/^\.github\/actions\//.test(p)) return true;
  if (/^\.circleci\//.test(p)) return true;
  if (/^\.gitlab-ci\.yml$/.test(p)) return true;
  if (/(^|\/)\.travis\.yml$/.test(p)) return true;
  return false;
}

function inferFromFiles(filesChanged: string[]): CommitKind | null {
  if (filesChanged.length === 0) return null;
  // Order: most specific FIRST so mutually-overlapping categorizers
  // don't false-positive. ci files often live under .github/ which
  // is more specific than "any markdown" so check ci before docs.
  if (filesChanged.every(isCiPath)) return "ci";
  if (filesChanged.every(isDocsPath)) return "docs";
  if (filesChanged.every(isTestPath)) return "test";
  if (filesChanged.every(isChorePath)) return "chore";
  return null;
}

/**
 * Parse the conventional-commit kind from a headline, with optional
 * fallback inference from changed file paths.
 *
 * Resolution order:
 *  1. Conventional-commit regex on the headline's first line.
 *  2. If that yields no match AND `filesChanged` is non-empty, attempt
 *     the all-files heuristic (docs / test / chore / ci).
 *  3. Otherwise null.
 *
 * Callers can pass `filesChanged` from any source — GitHub push webhook
 * (added + removed + modified concatenated), backfill's
 * `detail.files[].filename`, or anywhere else paths are available.
 */
export function parseCommitKind(
  headline: string | null | undefined,
  filesChanged: string[] = [],
): CommitKind | null {
  if (headline) {
    const firstLine = headline.split("\n", 1)[0]!.trim();
    const m = KIND_RE.exec(firstLine);
    if (m) return m[1]!.toLowerCase() as CommitKind;
  }
  // P2.2 fallback: rescue the ~30% of "other" commits whose intent is
  // unambiguous from filesChanged alone.
  return inferFromFiles(filesChanged);
}

// P2.8 — multipliers applied to a ChangedFileSignal's effective weight
// based on the parent commit's kind. The numbers reflect the default
// premise that refactors/chores/styles rarely break documented
// behaviour; per-org overrides are out of scope for this ticket.
export const COMMIT_KIND_MULTIPLIER: Record<CommitKind, number> = {
  feat: 1.0,
  fix: 1.0,
  perf: 1.0,
  revert: 1.0,
  refactor: 0.5,
  chore: 0.5,
  style: 0.5,
  build: 0.5,
  ci: 0.5,
  docs: 0.5,
  test: 0.5,
  other: 1.0,
};

/** Returns the effective-weight multiplier for the given commit kind.
 *  An unparseable / null kind is treated as neutral (1.0). */
export function commitKindMultiplier(kind: CommitKind | null | undefined): number {
  if (!kind) return 1.0;
  return COMMIT_KIND_MULTIPLIER[kind] ?? 1.0;
}

// S1.1 — extract the headline (first line) of a commit message, trimmed
// and truncated to MAX_COMMIT_HEADLINE_LEN characters. The body is never
// returned. Used by the push-webhook route + backfill job to populate
// RepoChangeEvent.commitHeadline; freshness summarisation reads this
// instead of fabricating from SHA + date.
//
// Returns null for missing/empty input so callers can store NULL.
export const MAX_COMMIT_HEADLINE_LEN = 200;

export function truncateCommitHeadline(
  message: string | null | undefined,
): string | null {
  if (!message) return null;
  const firstLine = message.split("\n", 1)[0]!.trim();
  if (firstLine.length === 0) return null;
  if (firstLine.length <= MAX_COMMIT_HEADLINE_LEN) return firstLine;
  return firstLine.slice(0, MAX_COMMIT_HEADLINE_LEN);
}
