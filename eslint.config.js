// ATL-048 — Root ESLint flat config for the antatlas monorepo.
//
// Goal (per `feedback_observability_baseline`): every log goes through
// the structured logger so REDACT_PATHS applies. Bare `console.*` calls
// in lib code bypass redaction — `no-console: error` blocks new ones
// at lint time.
//
// Non-goals (deliberately): type-aware rules (parserOptions.project +
// 5-10x slower). When a concrete need surfaces we revisit.

import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  // Files / dirs we never lint.
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/prisma/migrations/**",
      "**/.logs/**",
      "**/.pids/**",
      "**/coverage/**",
      "**/*.d.ts",
    ],
  },

  // Base rule sets for every TS file under packages/.
  {
    files: ["packages/*/src/**/*.ts"],
    languageOptions: {
      globals: { ...globals.node },
      ecmaVersion: 2024,
      sourceType: "module",
    },
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
    ],
    rules: {
      // The whole point of this task: no `console.*` in lib code.
      // `audit.ts`, `opsAlerts.ts`, `scheduler.ts` were exceptions in
      // prior reality; they now go through pino loggers.
      "no-console": "error",

      // The `recommended` ruleset is opinionated; soften the noisy ones
      // that aren't relevant to observability hygiene so the surface stays
      // adoptable. Real-bug rules (no-unused-vars etc.) stay on.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      // Allow unused `_`-prefixed args/vars (BullMQ unused `_job`, etc.).
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // Pino's `child({ ... })` and BullMQ payloads sometimes use empty
      // interface extensions; not worth blocking on this.
      "@typescript-eslint/no-empty-object-type": "off",

      // Pre-existing regex patterns in classifyPath.ts etc. use
      // explicit `\/` for readability inside `/.../` literals. The rule
      // is style-only and would force a noisy mass-fix unrelated to
      // observability hygiene. Revisit as a separate task if a reader
      // gets bitten by ambiguous regexes.
      "no-useless-escape": "off",
    },
  },

  // Overrides: console is fine in CLI tools and eval scripts where stdout
  // IS the user-facing channel. Tests also legitimately use console for
  // debugging, and `no-unused-vars` would be noisy for mock builders.
  // Tests get the loosest rule set — they're not production surface.
  {
    files: [
      "**/__tests__/**/*.ts",
      "**/scripts/**/*.ts",
      "**/eval/**/*.ts",
    ],
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-unused-vars": "off",
      // Tests mock + dynamically require modules; CLI scripts sometimes
      // do too. Not worth blocking on either case.
      "@typescript-eslint/no-require-imports": "off",
      // Pre-existing `// eslint-disable-next-line @typescript-eslint/no-explicit-any`
      // comments in some test files reference rules that aren't currently
      // active. Don't flag these as noise.
      "@typescript-eslint/ban-ts-comment": "off",
      // Test regex literals sometimes intentionally use multiple spaces
      // to match real input shapes. Not a hygiene risk in test code.
      "no-regex-spaces": "off",
    },
  },
);
