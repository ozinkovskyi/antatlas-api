# Drafter — streaming Claude API (eliminate timeout class)

**Status:** Backlog — P2 architectural.
**Effort estimate:** 3-5 days.
**Depends on:** nothing.

---

## The finding

`callClaudeExtended` (claude.client.ts:134) issues a blocking POST and waits for the full response. With:
- Tier 1 output rate-limit: 8K tokens/min
- Typical drafter output: 15-25K tokens (full XHTML body rewrite)
- Result: 3-8 min latency per drafter run

We just shipped a 10-min undici timeout (2026-05-14) as a stop-gap. That works but is fragile — the underlying problem is "one blocking HTTP that holds the connection idle for minutes." Anthropic explicitly recommends streaming for outputs >~5min generation time.

## Proposed fix

Switch the drafter's Claude path to streaming via Anthropic's SSE endpoint.

### Architecture

```ts
// claude.client.ts (new helper)
export async function* streamClaude(
  systemPrompt: string,
  userMessage: string,
  maxTokens: number,
): AsyncIterable<{ delta: string; usage?: TokenUsage }> {
  const resp = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: { /* x-api-key, anthropic-version, accept: text/event-stream */ },
    body: JSON.stringify({ ...payload, stream: true }),
    dispatcher: extendedDispatcher,
  });
  // parse SSE: yield each `content_block_delta` event's text
}
```

Drafter consumer:

```ts
// generateDocUpdateDraft.ts
let buffer = "";
let lastProgressAt = Date.now();
for await (const chunk of ctx.streamClaude(prompt, userMessage, maxTokens)) {
  buffer += chunk.delta;
  if (Date.now() - lastProgressAt > 5000) {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { draftProgressBytes: buffer.length, draftProgressUpdatedAt: new Date() },
    });
    lastProgressAt = Date.now();
  }
}
llmRaw = buffer;
```

### Benefits

| | Today (blocking) | With streaming |
|---|---|---|
| Connection idle time | up to 8 min | always <5 sec between deltas |
| Undici timeout risk | binding (5-10 min) | gone (each delta resets timeout) |
| User-visible progress | "Drafted X ago" only after completion | "Drafted 47% of body…" while running |
| Cancel mid-flight | not possible without breaking change | `AbortController` aborts the stream cleanly |
| Total wall-clock time | unchanged (Anthropic still paces at rate-limit) | unchanged |

### Schema delta

Add to `DocUpdateProposal`:
```prisma
draftProgressBytes      Int?         // bytes streamed so far; null when not running
draftProgressUpdatedAt  DateTime?    // for stale-progress detection in UI
```

These are progress columns, not derived state — clear them on success/abstain.

### UI integration

`ProposalRow.tsx` shows "Drafting… (12 KB so far)" instead of nothing when `draftProgressBytes !== null`. With per-stage refresh (see `refresh-progress-and-cancel.md`) the UX becomes:

> "Stale — Drafting… 47 KB / ~55 KB (estimated 1m left)"

### Cancel

Adding cancel support requires `AbortController` plumbed through the BullMQ job. Same pattern as `refresh-progress-and-cancel.md`'s cooperative cancel; just at the streaming level.

## Risks

- SSE reconnection on transient network blip: needs careful resume-from-token-N handling. Anthropic provides usage info in the final event — can do partial-save + abstain on disconnect mid-stream.
- Postgres write amplification (4-5 updates per drafter run for progress). Acceptable; row is small, write is local.

## Verification

- Unit test: streamClaude yields deltas, accumulates correctly.
- Integration test: drafter on a fixture body produces same final `draftBody` whether streamed or blocked.
- E2E: drafter on cc_api Tech Doc shows progressing `draftProgressBytes`, completes within Anthropic's actual generation time + ~1s buffer.

## Out of scope

- Mid-stream prompt mutation (Anthropic doesn't support; would need a multi-turn refactor).
- Multi-model A/B during streaming.

## Re-open trigger

Ship if either:
1. Undici 10-min timeout starts firing on Tier 2/3 with even larger bodies (>200KB).
2. UI feedback explicitly asks for "what's happening during draft?" visibility.
