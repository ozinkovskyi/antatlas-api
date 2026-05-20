// Minimum-viable CODEOWNERS parser.
//
// GitHub CODEOWNERS reference:
// https://docs.github.com/en/repositories/managing-your-repositories-settings-and-features/customizing-your-repository/about-code-owners
//
// Each non-blank, non-comment line is: `<pattern> <owner1> [owner2 ...]`.
// Owners are GitHub handles (`@user`, `@org/team`) or email addresses.
// Invalid owner tokens are dropped silently so a partially-broken file
// still yields the valid rules — matches GitHub's permissive UI behavior.

import type { CodeownersRule } from "@antatlas/shared";

export type { CodeownersRule };

const HANDLE_RE = /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseCodeowners(content: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const noComment = stripInlineComment(rawLine).trim();
    if (!noComment) continue;
    const parts = noComment.split(/\s+/);
    if (parts.length < 2) continue;
    const [pattern, ...rawOwners] = parts;
    const owners = rawOwners.filter(isValidOwner);
    if (owners.length === 0) continue;
    rules.push({ pattern, owners });
  }
  return rules;
}

// CODEOWNERS supports `#` comments anywhere on a line. Escapes aren't part
// of the GitHub spec, so a literal `#` mid-pattern is unsupported (matches
// GitHub).
function stripInlineComment(line: string): string {
  const hash = line.indexOf("#");
  return hash === -1 ? line : line.slice(0, hash);
}

function isValidOwner(token: string): boolean {
  return HANDLE_RE.test(token) || EMAIL_RE.test(token);
}
