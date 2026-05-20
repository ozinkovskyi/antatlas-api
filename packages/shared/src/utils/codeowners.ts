// CODEOWNERS pattern matcher.
//
// GitHub's CODEOWNERS pattern syntax is gitignore-ish but with last-rule-wins
// semantics (not first-match). Spec:
// https://docs.github.com/en/repositories/managing-your-repositories-settings-and-features/customizing-your-repository/about-code-owners#codeowners-syntax
//
// Supported patterns (covers virtually all real-world CODEOWNERS files):
//   *                — catch-all
//   *.ext            — files with the given extension (any depth)
//   /path/           — anchored directory (matches anything under it)
//   path/            — same name anywhere in the tree
//   /path/file.ext   — exact anchored file
//   path/file.ext    — same name anywhere
//   **/             — explicit deep match (also implicit for directory rules)
//
// Negation (`!pattern`) and `#`-prefixed lines are handled by the parser, not
// here. Callers pass POSIX-style paths without a leading slash.

export interface CodeownersRule {
  pattern: string;
  owners: string[];
}

export function resolveOwners(rules: CodeownersRule[], filePath: string): string[] {
  const normalized = filePath.replace(/^\/+/, "");
  for (let i = rules.length - 1; i >= 0; i--) {
    if (matchPattern(rules[i].pattern, normalized)) {
      return rules[i].owners;
    }
  }
  return [];
}

function matchPattern(pattern: string, path: string): boolean {
  if (pattern === "*") return true;

  // Trailing slash → directory rule. Matches any path under that directory.
  const isDir = pattern.endsWith("/");
  // Leading slash → anchored to repo root. Anywhere otherwise.
  const isAnchored = pattern.startsWith("/");

  let body = pattern;
  if (isDir) body = body.slice(0, -1);
  if (isAnchored) body = body.slice(1);
  // Strip leading "**/" which is implicit for unanchored rules anyway.
  if (body.startsWith("**/")) body = body.slice(3);

  // For directory rules ("/api/" or "api/"), we want to match anything under
  // that directory.
  if (isDir) {
    const dirRegex = isAnchored
      ? new RegExp(`^${escapeAndExpand(body)}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${escapeAndExpand(body)}(?:/.*)?$`);
    return dirRegex.test(path);
  }

  // File rules.
  const fileRegex = isAnchored
    ? new RegExp(`^${escapeAndExpand(body)}$`)
    : new RegExp(`(?:^|/)${escapeAndExpand(body)}$`);
  return fileRegex.test(path);
}

// Convert a CODEOWNERS pattern body to a regex source: `*` → any chars
// except `/`, `**` → any chars including `/`, `?` → any single char.
// All other regex metacharacters are escaped.
function escapeAndExpand(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  return out;
}
