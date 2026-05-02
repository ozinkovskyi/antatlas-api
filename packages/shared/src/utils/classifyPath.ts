import type { FileCategory } from "@prisma/client";

/**
 * P1.2c — deterministic path → FileCategory mapping.
 *
 * Pure function: given a repo-relative file path, return the category that
 * drives the freshness algorithm's relevance weighting (see memory
 * `project_freshness_decision_logic.md` §3 weights, §2 Filter 2).
 *
 * Rules are checked in order; first match wins. Specific patterns (e.g. test
 * files) MUST come before broader directory patterns (e.g. routes/) so a
 * file like `routes/foo.test.ts` is classified TEST, not API.
 *
 * Adding a new rule: prefer narrowest pattern, place it ahead of any rule
 * it could shadow, and add a fixture to classifyPath.test.ts.
 */

export interface PathGlobRule {
  pattern: RegExp;
  category: FileCategory;
}

export const PATH_GLOB_RULES: PathGlobRule[] = [
  // ── TEST (must precede API/SCHEMA/etc. — `routes/foo.test.ts` is a test) ──
  { pattern: /(^|\/)__tests__\//, category: "test" },
  { pattern: /(^|\/)tests?\//, category: "test" },
  { pattern: /(^|\/)cypress\//, category: "test" },
  { pattern: /(^|\/)e2e\//, category: "test" },
  { pattern: /\.(test|spec)\.[a-z0-9]+$/i, category: "test" },
  // Go convention: name_test.go (underscore suffix, no dot)
  { pattern: /_test\.go$/i, category: "test" },

  // ── SCHEMA ──
  { pattern: /(^|\/)schema\.prisma$/, category: "schema" },
  { pattern: /\.(graphql|gql)$/i, category: "schema" },
  { pattern: /\.proto$/i, category: "schema" },
  { pattern: /(^|\/)migrations\//, category: "schema" },

  // ── API specs (in any directory) ──
  { pattern: /(^|[\/_-])openapi.*\.(ya?ml|json)$/i, category: "api" },
  { pattern: /(^|[\/_-])swagger.*\.(ya?ml|json)$/i, category: "api" },
  { pattern: /(^|[\/_-])asyncapi.*\.(ya?ml|json)$/i, category: "api" },

  // ── API by directory convention ──
  { pattern: /(^|\/)routes\//, category: "api" },
  { pattern: /(^|\/)handlers\//, category: "api" },
  { pattern: /(^|\/)controllers\//, category: "api" },
  { pattern: /(^|\/)endpoints\//, category: "api" },

  // ── INFRA ──
  { pattern: /(^|\/)terraform\//, category: "infra" },
  { pattern: /\.tf$/, category: "infra" },
  { pattern: /(^|\/)k8s\//, category: "infra" },
  { pattern: /(^|\/)helm\//, category: "infra" },
  { pattern: /(^|\/)charts\//, category: "infra" },
  { pattern: /(^|\/)\.github\/workflows\//, category: "infra" },
  { pattern: /(^|\/)Makefile$/, category: "infra" },

  // ── CONFIG ──
  { pattern: /(^|\/)Dockerfile$/i, category: "config" },
  { pattern: /(^|\/)docker-compose\.(ya?ml)$/i, category: "config" },
  { pattern: /(^|\/)\.env(\..+)?$/, category: "config" },
  { pattern: /\.config\.(ts|js|json|cjs|mjs)$/i, category: "config" },
  { pattern: /(^|\/)tsconfig.*\.json$/i, category: "config" },
  { pattern: /(^|\/)package\.json$/, category: "config" },
  { pattern: /(^|\/)pnpm-lock\.yaml$/, category: "config" },
  { pattern: /(^|\/)package-lock\.json$/, category: "config" },
  { pattern: /(^|\/)yarn\.lock$/, category: "config" },

  // ── DOC ──
  { pattern: /(^|\/)docs?\//, category: "doc" },
  { pattern: /\.(md|mdx|rst)$/i, category: "doc" },
  { pattern: /(^|\/)README(\.[^\/]+)?$/i, category: "doc" },
  { pattern: /(^|\/)CHANGELOG(\.[^\/]+)?$/i, category: "doc" },
];

/** Classify a single repo-relative file path. Returns "other" if no rule matches. */
export function classifyPath(path: string): FileCategory {
  for (const rule of PATH_GLOB_RULES) {
    if (rule.pattern.test(path)) return rule.category;
  }
  return "other";
}
