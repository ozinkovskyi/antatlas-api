import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

// P1.5d trust-gate test
//
// Invariant: every call to getFileContent / getPageContent in production
// worker code must be wrapped in withEphemeralFetch(). The wrapper writes
// a SourceFetchAudit row, then drops the local content reference. Any
// call outside the wrapper is a leak: it reads customer source content
// without a corresponding audit row, breaking the "we don't keep raw
// content" trust claim.
//
// Allow-list:
//   - withEphemeralFetch.ts: defines the wrapper itself.
//   - github.client.ts:      defines getFileContent.
//   - confluence.client.ts:  defines getPageContent.
// New files added to the allow-list need explicit reviewer sign-off.

const SCAN_DIRS = ["src/jobs", "src/integrations"];

const WORKER_ROOT = join(__dirname, "..", "..", "..");

const ALLOW_LIST = new Set<string>(
  [
    "src/integrations/withEphemeralFetch.ts",
    "src/integrations/github.client.ts",
    "src/integrations/confluence.client.ts",
  ].map((p) => p.split("/").join(sep)),
);

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
      yield* walk(full);
    } else if (full.endsWith(".ts")) {
      yield full;
    }
  }
}

describe("trust gate: no unaudited raw-content fetches", () => {
  it("every getFileContent / getPageContent call site is wrapped in withEphemeralFetch", () => {
    const offenders: Array<{ file: string; line: number; text: string }> = [];

    for (const subdir of SCAN_DIRS) {
      const root = join(WORKER_ROOT, subdir);
      let exists = true;
      try {
        statSync(root);
      } catch {
        exists = false;
      }
      if (!exists) continue;

      for (const file of walk(root)) {
        const rel = relative(WORKER_ROOT, file);
        if (ALLOW_LIST.has(rel)) continue;

        const lines = readFileSync(file, "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const text = lines[i] ?? "";
          // We look for invocation: `getFileContent(`, `getFileContentOrNull(`,
          // or `getPageContent(`. Imports like `import { getFileContent } from ...`
          // have no `(` after the name.
          if (!/\b(?:getFileContent(?:OrNull)?|getPageContent)\(/.test(text)) continue;

          // Any reference inside a withEphemeralFetch(...) block will have
          // `withEphemeralFetch(` appear within ~12 lines above the call.
          const lookbackStart = Math.max(0, i - 12);
          const window = lines.slice(lookbackStart, i + 1).join("\n");
          if (!window.includes("withEphemeralFetch(")) {
            offenders.push({ file: rel, line: i + 1, text: text.trim() });
          }
        }
      }
    }

    if (offenders.length > 0) {
      const msg = offenders
        .map((o) => `  ${o.file}:${o.line}  ${o.text}`)
        .join("\n");
      throw new Error(
        `Unaudited raw-content fetch(es) detected — every getFileContent / getPageContent ` +
          `call must run inside withEphemeralFetch(). Offenders:\n${msg}\n\n` +
          `If a new wrapper / target file is legitimate, add it to ALLOW_LIST in ` +
          `packages/worker/src/__tests__/trust/noUnauditedFetch.test.ts (with reviewer sign-off).`,
      );
    }

    expect(offenders).toEqual([]);
  });
});
