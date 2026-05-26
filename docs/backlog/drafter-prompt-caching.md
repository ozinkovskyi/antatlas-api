# Drafter — Anthropic prompt caching on the system prompt

**Status:** Backlog — P1 perf.
**Effort estimate:** 4h.
**Depends on:** nothing.

---

## The finding

`PROPOSAL_DRAFT_SYSTEM_PROMPT` at `packages/worker/src/integrations/claude.client.ts:154-247` is ~93 lines / 4753 chars / **~1188 tokens** of patch-output instructions. It is:

- **Constant** at runtime — no per-call substitution.
- **Sent on every drafter call** via `streamClaude` (`claude.client.ts:278+`), which is wrapped by `callClaudeExtended` and injected as `ctx.callClaude` in `generateDocUpdateDraft.runner.ts:95-101`. Also sent via `callClaude` (`:71-100`) for linker + summarizer.
- **Never cached** — no `cache_control` field appears anywhere in `claude.client.ts`.

The drafter runs many times in close succession during a refresh storm (`computeFreshness.ts:619, 670` enqueues one job per drifted/stale page). For an org with 30 drifted docs, that's 30 redundant ~1.2K-token system-prompt charges and 30 cold-cache TTFB hits.

Anthropic prompt caching (5-min TTL) charges cache reads at ~10% the standard input rate.

**Model cache-floor caveat:** Sonnet's minimum cacheable prompt is 1024 tokens, Haiku's is 2048. Our 1188-token system prompt **does** cache on Sonnet (`drafter` role) but **does not** cache on Haiku (`drafter-fast` adaptive route per Win #16). Linker + summarizer use Sonnet — they cache. Drafter-fast pays the full uncached cost; treat that as cost-neutral (Haiku's per-token rate is so low the savings would round to noise anyway).

## Proposed fix

Three subtasks — none of them ship value alone, all three needed for the telemetry loop to close.

### 1. Tag the system prompt for caching (BOTH client functions)

Tag in `streamClaude` AND `callClaude` — otherwise linker + summarizer (which use the non-streaming `callClaude`) get nothing.

`streamClaude` (`claude.client.ts:296`):
```ts
body: JSON.stringify({
  model,
  max_tokens,
  system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: userMessage }],
  stream: true,
}),
```

`callClaude` (`claude.client.ts:83-88`): same shape — change `system: systemPrompt` → `system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }]`.

Every system prompt in `claude.client.ts` is static. Cost of cache-tagging a low-volume role is zero on miss; benefit on hits is meaningful even for the small ones.

### 2. Extend SSE parser + `ClaudeStreamChunk` to surface cache tokens (REQUIRED for #3)

Today (`claude.client.ts:251-260, 332-337`): `ClaudeStreamChunk` has only `delta / inputTokens / outputTokens`; SSE event `usage` is typed as `{ input_tokens?: number }` only. Without this extension the new fields below are unreachable.

Add to `ClaudeStreamChunk`: `cacheReadInputTokens?: number`, `cacheCreationInputTokens?: number`.
Add to event-shape type: `cache_read_input_tokens?: number`, `cache_creation_input_tokens?: number` on `message.usage`.
On `message_start`: capture both cache counters off `event.message.usage`. Emit on the final `message_delta` yield alongside `outputTokens`.

For `callClaude` (non-streaming): parse `data.usage.cache_read_input_tokens` / `.cache_creation_input_tokens` from the JSON response and surface via a new return-object variant if needed.

### 3. Persist + surface cache-hit telemetry

`DrafterRunLog` schema add: `cacheReadInputTokens INT?`, `cacheCreationInputTokens INT?`. Migration `drafter_runlog_cache_tokens`.

Wire from the Claude-call site in `generateDocUpdateDraft.ts:389-394` through `writeRunLog` (`:885+`). Extend `CallClaudeFn` to return `Promise<{ text: string; usage?: CallClaudeUsage }>` so the orchestrator can read the cache counts off the call result.

Surface in `/api/v1/diagnostics/drafter-outcomes` (`proposals.ts:422-481`): add `cacheHitRate = sum(cacheRead) / sum(cacheRead + cacheCreation + uncached_input)`.

## Expected impact

- **Input-token cost:** ~5-8% reduction on **Sonnet** drafter calls once cache warms (~1188-token system prompt against typical ~15-25K total input). Linker + summarizer see similar % reduction. Haiku (drafter-fast) sees nothing — below cache floor.
- **TTFB:** ~0.3-0.7s shorter on cached calls (per Anthropic docs; cache reads skip prefill).
- **Cost shape:** First call per (model, system-prompt) 5-min window pays cache-write surcharge (~125% standard rate on the cached tokens); subsequent calls pay ~10%. Per-org break-even at call #2 within window. Drafter routinely fires 5-30 calls per org per refresh — well above break-even.

## Risk

Trivial.

- Anthropic falls back to a regular full-cost call on cache miss — worst case identical to today.
- Cache key includes the full system prompt content; any model/role change naturally invalidates.
- Pricing surcharge on first write is bounded by call volume; for low-volume roles (linker, summarizer) the surcharge is negligible.

## Verification

- **Unit test (`claude.client.test.ts`):** assert the constructed request body in BOTH `callClaude` and `streamClaude` contains `system: [{ ..., cache_control: { type: "ephemeral" } }]`.
- **Unit test (`generateDocUpdateDraft.test.ts`):** assert `writeRunLog` persists `cacheReadInputTokens` + `cacheCreationInputTokens` from the mock usage tuple.
- **Integration test (manual, dev):** fire two drafters back-to-back on the same org. Inspect Pino log output of the runner — the second should report `cacheReadInputTokens > 0`.
- **Production observability:** `/api/v1/diagnostics/drafter-outcomes?since=7d` should report a non-null `cacheHitRate` field; for a Sonnet-dominant org it should stabilize ≥0.5 within a week (the read rate, not the absolute hit count — adaptive routing sends some traffic to Haiku where caching is N/A).

## Out of scope

- Caching the per-call user message — bodies and evidence change every run; no value.
- Multi-tier caching (e.g. cache_control on a partial-static user-message prefix). Defer until single-tier metrics are in.
