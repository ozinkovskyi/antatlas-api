# Drafter — `max_tokens=2000` truncates Claude on real pages

**Status:** **RESOLVED 2026-05-14.** Drafter now sizes `max_tokens` from `consent.maxBodyBytes` via `computeMaxOutputTokens()`. For default 100KB cap → 34,358 tokens (was 2,000).
**Discovered:** 2026-05-13, during T1/T2 verification retry.
**Effort estimate:** <1 day (delivered same-day).
**Depends on:** nothing.

## Resolution

Landed:
- `proposalDrafterUtils.ts` — new pure helper `computeMaxOutputTokens(maxBodyBytes)` returning `Math.ceil(maxBodyBytes / 3) + 1024`. Constants `OUTPUT_BYTES_PER_TOKEN_ESTIMATE=3` and `OUTPUT_TOKEN_HEADROOM=1024` exported for reasoning.
- `generateDocUpdateDraft.ts` — `CallClaudeFn` widened to `(system, user, maxTokens?) => Promise<string>`. Drafter call site passes `computeMaxOutputTokens(consent.maxBodyBytes)`.
- `generateDocUpdateDraft.runner.ts` — production binding swapped from `callClaude` to `callClaudeExtended` so the cap actually reaches Anthropic.

Tests:
- `proposalDrafterUtils.test.ts` — 5 tests on `computeMaxOutputTokens` (cap correctness, linearity, no-truncation invariant, regression guard against the 2000 cliff, exported-constants pin).
- `generateDocUpdateDraft.test.ts` — 3 drafter-level tests confirming `max_tokens` is passed and scales with `consent.drafterMaxBodyBytes`.

Audit count unchanged at 4 (call site pattern `ctx.callClaude(...)` still matches the regex).

The next time proposal `e2841229-f009-48e0-a0bd-8df2796b4c37` is enqueued, the drafter will have headroom for the entire cc_api page. Flip `drafterDebugLogRawOnFailure` back to `false` once a fresh retry succeeds (still ON for `org 32a1d3f1-…`).

---

## Original report (kept for context)

---

## The finding

T1's debug log captured Claude's raw response on the cc_api Tech Doc page. The validator rejected the output at `line 4 column 950` with `boolean attribute 'data-table</antatlas-root' is not allowed`. The captured slice (last 200 chars of Claude's response):

```
…/ol><!--ANTATLAS-MACRO-1--><h1 local-id="...">Tech Stack</h1>
<p local-id="...">The following table outlines the core
technologies and libraries used in the cc_api service:</p>
<table data-table
```

Claude's output ends mid-attribute. The closing `</antatlas-root>` from the validator's parsing wrapper (`proposalDrafterUtils.ts:106`) gets concatenated directly to `data-table`, which is what the XHTML parser then complains about. Total raw length was **6000 chars (~1500 tokens)** — well under what we'd expect for a 60 KB page rewrite.

## Root cause

`packages/worker/src/integrations/claude.client.ts:16`:

```ts
export async function callClaude(systemPrompt: string, userMessage: string): Promise<string> {
  const resp = await fetch(CLAUDE_API_URL, {
    // ...
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 2000,   // ← hardcoded cap
      // ...
    }),
  });
}
```

The drafter's runner (`generateDocUpdateDraft.runner.ts:84`) binds the drafter context's `callClaude` to this 2000-token-capped function. For a doc rewrite that should preserve the entire page body, 2000 tokens ≈ ~6-8 KB of output — far too small for any non-trivial Confluence page.

`callClaudeExtended` already exists in the same file (`claude.client.ts:134`) with a default of 4096 and a configurable `maxTokens` parameter. The drafter just isn't using it.

## Proposed fix

**One-line change:** swap the drafter's Claude binding from `callClaude` to a `callClaudeExtended` call with a drafter-appropriate output cap.

Choose the cap based on the per-org `drafterMaxBodyBytes` (K3). The default input cap is 100 KB; the output should at minimum match. Conservative recommendation: **`maxTokens = Math.ceil(consent.maxBodyBytes / 3)`** — gives ~3.3 chars/token (matches Claude's actual ratio for XHTML) with headroom. For default 100 KB input → ~33 K output tokens, well within Claude Sonnet 4's 64K output limit.

Patch sketch:

```diff
- // generateDocUpdateDraft.runner.ts:84
- callClaude: callClaudeReal,
+ callClaude: (system, user) =>
+   callClaudeExtended(system, user, Math.ceil(maxBodyBytes / 3)),
```

The runner needs to know `consent.maxBodyBytes` at bind time, which means either:
- Moving the binding inside the per-job handler (after `loadConsent`), so each call sees the right cap, OR
- Threading `maxBodyBytes` through a new `DrafterPolicy.maxOutputTokens` field.

The first is simpler — it adds one extra closure per drafter run, no extra config surface.

## Regression test

Add a worker unit test that exercises the truncation pattern explicitly. Mock the Claude response with output that ends mid-tag and assert the drafter still produces sensible behavior. The existing "abstain on malformed XHTML" test covers the symptom; we want a test that pins the **input-output size invariant** — when input is X bytes, output cap is at least X bytes' worth of tokens.

Sketch:

```ts
// generateDocUpdateDraft.test.ts (extend)
it("uses an output token budget proportional to drafterMaxBodyBytes (regression for 2026-05-13)", async () => {
  let observedMaxTokens: number | null = null;
  const { ctx } = buildCtx(baseState(), {
    callClaude: async (system, user) => {
      // Capture what the runner asked for. (Requires switching the test
      // surface to inspect the maxTokens param — make callClaude in
      // DrafterContext take (system, user, maxTokens?).)
      // …
    },
  });
  await generateDocUpdateDraft(ctx, PROPOSAL_ID);
  expect(observedMaxTokens).toBeGreaterThanOrEqual(8000);
});
```

(Test shape depends on whether we widen the `CallClaudeFn` signature or add it to `DrafterPolicy`. Pick the more pin-able route at implementation time.)

## Trust-model

No data-flow change. We're sending the SAME data to Claude (current body, consent-gated); only the response cap changes. `docBodyToLLM` gate at `generateDocUpdateDraft.ts:187-188` is unchanged.

## Cost note

Claude Sonnet 4 pricing is per token. Raising max_tokens doesn't increase cost on its own — Claude only generates as many tokens as it needs to complete the response. The 2000-token cap was costing us correctness, not saving us money.

## Re-open trigger

Effectively always. The fix is small, the bug is reproducible, and the impact (drafter unusable on any real Confluence page >8KB) is acute. The only reason this is a backlog entry rather than an in-flight PR is to give the human reviewer a chance to confirm the proposed binding change matches their preference (closure vs. policy field).

## Operational state right now

- Proposal `e2841229-f009-48e0-a0bd-8df2796b4c37` is still `status=open` with `draftError=invalid-output`. It WILL re-draft successfully the next time the worker has the fix in dist.
- The `drafterDebugLogRawOnFailure=true` flag is still ON for org `32a1d3f1-e683-40d7-8605-93ff3f0d3c20` — intentionally, per the verification plan's diagnostic-path contract. Flip back to false once the max_tokens fix lands and a fresh retry succeeds.

## Out of scope

- Streaming Claude output. A streamed call could detect truncation, but adds complexity. The right fix is to give Claude enough budget to finish in one shot.
- Per-call dynamic sizing (estimate input → set maxTokens). Useful eventually; for now a fixed multiplier of input size is sufficient.
- Removing `callClaude` altogether. Other call sites (`linkDocsToCode`, summary generation) legitimately need a small cap for cheap calls. Keep both functions.
