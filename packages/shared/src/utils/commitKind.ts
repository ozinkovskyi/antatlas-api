import type { CommitKind } from "../types/jobs.js";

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

export function parseCommitKind(headline: string | null | undefined): CommitKind | null {
  if (!headline) return null;
  // Match against the FIRST line only — defensive against accidental
  // multi-line input. Then match against the conventional-commit prefix.
  const firstLine = headline.split("\n", 1)[0]!.trim();
  const m = KIND_RE.exec(firstLine);
  if (!m) return null;
  return m[1]!.toLowerCase() as CommitKind;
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
