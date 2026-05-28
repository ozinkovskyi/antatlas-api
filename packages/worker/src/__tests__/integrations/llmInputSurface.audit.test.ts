import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// F3 (A3) — LLM input surface audit, codified.
//
// The A3 audit memo (antatlas-api/docs/audits/f1f2-llm-input-audit-2026-05.md)
// enumerates every Claude call site in the worker and pins which ones may
// transmit doc-body content. This test asserts THE NUMBER OF CALL SITES doesn't
// grow without being audited. When a new callClaude/callClaudeExtended site
// lands, this test fails — the author must:
//   1. Update the A3 audit memo with the new site's inputs.
//   2. Bump EXPECTED_CALL_SITES.
//   3. If the new site transmits body, gate it on docBodyToLLM (not noLLMMode).
//
// The "engine" framing: trust gates are easier to defend when their inputs
// are explicit, counted, and tested. Adding a Claude call without the audit
// memo update is now a CI-detectable regression.

const WORKER_SRC = join(__dirname, "..", "..");

/** Count all LLM-intent declarations across the worker src tree, excluding
 *  tests and claude.client.ts itself. An "intent declaration" is either:
 *    • a direct call to one of the Anthropic bridges
 *      (callClaude / callClaudeExtended / *WithUsage variants), OR
 *    • a metered-caller construction
 *      (makeRoleCaller / makeExtendedRoleCaller — v2 audit-friendly seam).
 *  Pure DI passthroughs (`ctx.callClaude(`, `opts.callClaude(`) are NOT
 *  intent declarations — they forward whatever was bound upstream — so
 *  they're excluded via lookbehind. Adding ONE intent site requires
 *  updating EXPECTED_CALL_SITES and the A3 audit memo. */
function listClaudeCallSites(): { file: string; line: number; snippet: string }[] {
  const results: { file: string; line: number; snippet: string }[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "node_modules") continue;
        visit(path);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      if (entry.name === "claude.client.ts") continue;
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        // Skip pure-comment lines.
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        // (?<![.\w]) excludes ctx.callClaude / opts.callClaude / partial-name
        // matches; only top-level module function invocations count.
        if (
          /(?<![.\w])(callClaudeWithUsage|callClaudeExtendedWithUsage|callClaude|callClaudeExtended|makeRoleCaller|makeExtendedRoleCaller)\(/.test(
            line,
          )
        ) {
          results.push({ file: path, line: i + 1, snippet: trimmed });
        }
      }
    }
  };
  visit(WORKER_SRC);
  return results;
}

// A3 audit (2026-05-13) enumerated three call sites. B1 added the drafter
// (fourth). v2 (Commit 2 — usage accounting) consolidated all four sites
// onto two seams — `makeRoleCaller` / `makeExtendedRoleCaller` for
// linker/summarizer/docgen, and a `callClaudeExtendedWithUsage` closure
// in the drafter runner. The intent-declaration count stays at FOUR:
//   1. linkDocsToCode.ts        — makeRoleCaller("linker") (body to Claude, gated on noLLMMode)
//   2. computeFreshness.ts      — makeRoleCaller("summarizer") (metadata only, gated on noLLMMode)
//   3. generateDocs.ts          — makeExtendedRoleCaller("docgen") (source to Claude, gated on noLLMMode)
//   4. generateDocUpdateDraft.runner.ts — callClaudeExtendedWithUsage closure
//                                  (body to Claude, gated on docBodyToLLM + noLLMMode)
//
// If the count changes, update this constant AND the A3 audit memo:
// antatlas-api/docs/audits/f1f2-llm-input-audit-2026-05.md
const EXPECTED_CALL_SITES = 4;

describe("LLM input surface audit (A3)", () => {
  it(`worker contains exactly ${EXPECTED_CALL_SITES} Claude call sites — adding one requires updating the A3 memo`, () => {
    const sites = listClaudeCallSites();
    if (sites.length !== EXPECTED_CALL_SITES) {
      const formatted = sites.map((s) => `  ${s.file}:${s.line}  ${s.snippet}`).join("\n");
      throw new Error(
        `Found ${sites.length} Claude call site(s), expected ${EXPECTED_CALL_SITES}.\n\n` +
          `If you added or removed a call site, you must also:\n` +
          `  • Update antatlas-api/docs/audits/f1f2-llm-input-audit-2026-05.md (or successor)\n` +
          `  • Document the new site's inputs against the trust-gate matrix\n` +
          `  • Pick the correct consent flag (noLLMMode for metadata; docBodyToLLM for body)\n` +
          `  • Bump EXPECTED_CALL_SITES in this test\n\n` +
          `Current call sites:\n${formatted}\n`,
      );
    }
    expect(sites.length).toBe(EXPECTED_CALL_SITES);
  });

  it("freshnessSummary.ts uses noLLMMode (metadata-only inputs — audit-confirmed)", () => {
    const file = readFileSync(join(WORKER_SRC, "jobs", "freshnessSummary.ts"), "utf8");
    // Sanity-check the helper accepts a noLLMMode option (B1 reuses this pattern).
    expect(file).toMatch(/noLLMMode/);
  });

  it("linkDocsToCode.ts and generateDocs.ts gate body-to-LLM on noLLMMode — pre-existing precedents", () => {
    const link = readFileSync(join(WORKER_SRC, "jobs", "linkDocsToCode.ts"), "utf8");
    expect(link).toMatch(/!cfg\.noLLMMode/);

    const gen = readFileSync(join(WORKER_SRC, "jobs", "generateDocs.ts"), "utf8");
    expect(gen).toMatch(/noLLMMode/);
  });

  it("generateDocUpdateDraft.ts gates body-to-LLM on docBodyToLLM (F3 stricter consent)", () => {
    // The drafter is the only call site that uses the new consent flag.
    // The pre-existing surfaces continue to use noLLMMode for backward
    // compatibility (see audit memo).
    const drafter = readFileSync(
      join(WORKER_SRC, "jobs", "generateDocUpdateDraft.ts"),
      "utf8",
    );
    expect(drafter).toMatch(/docBodyToLLM/);
    expect(drafter).toMatch(/no-consent/);
  });
});
