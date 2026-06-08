import { Agent } from "undici";
import { AnthropicMessageResponseSchema } from "@antatlas/shared";
import { config } from "../config.js";
import type { UsageRecorder } from "./metered.js";

const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

// Win #15b — LLM model selection per use-case (SOLID, config-driven).
//
// Callers declare INTENT (their role) via `modelForRole(role)` and never
// touch model strings directly. The resolver reads from `config` which is
// env-overridable — operators can swap a model per role without code
// change (e.g. `LLM_DRAFTER_MODEL=claude-opus-4-7 pnpm dev:worker`).
//
// SOLID:
//   • S — config owns the model selection; client owns the HTTP I/O;
//         callers own the role intent. Three separate concerns.
//   • O — adding a 4th role = +1 field in config + 1 line below.
//         Zero changes in `streamClaude` / `callClaude` / callsites.
//   • I — callers see only `modelForRole(role)`. They never see env
//         vars, fallbacks, or model strings.
//   • D — high-level callers depend on the `modelForRole` abstraction;
//         low-level config can change without touching them.
export type LlmRole = "drafter" | "drafter-fast" | "linker" | "summarizer" | "docgen";

const MODEL_RESOLVERS: Record<LlmRole, () => string> = {
  drafter: () => config.LLM_DRAFTER_MODEL,
  // Win #16 — adaptive fast route. Intent-named (not coupled to "haiku")
  // so the model family can swap via env without code change.
  "drafter-fast": () => config.LLM_DRAFTER_FAST_MODEL,
  linker: () => config.LLM_LINKER_MODEL,
  summarizer: () => config.LLM_SUMMARIZER_MODEL,
  // Doc-section generation is a "drafter-class" task today — same model,
  // different role tag so AiUsageEvent breakdown counts it separately.
  docgen: () => config.LLM_DRAFTER_MODEL,
};

/** Resolve the Anthropic model ID for a given LLM role. Reads from
 *  `config` so env-overrides apply at boot. */
export function modelForRole(role: LlmRole): string {
  return MODEL_RESOLVERS[role]();
}

/** Dependencies every metered caller needs. `orgId` scopes the audit
 *  row + counter; `recorder` carries the (currently no-op) quota gate
 *  + the AiUsageEvent / OrgUsageCounter write; `jobId` is optional
 *  diagnostic context surfaced on the AiUsageEvent row. */
export interface MakeRoleCallerOpts {
  orgId: string;
  recorder: UsageRecorder;
  jobId?: string;
}

/** Partial-application helper: returns a `(system, user) => Promise<string>`
 *  bound to a role + the metering recorder. Every call (a) hits checkQuota
 *  pre-flight (no-op in Commit 2), then (b) writes an AiUsageEvent post-flight
 *  with the real input/output/cache token counts and the Anthropic message id
 *  for retry-safe idempotency. */
export function makeRoleCaller(
  role: LlmRole,
  opts: MakeRoleCallerOpts,
): (systemPrompt: string, userMessage: string) => Promise<string> {
  return async (systemPrompt, userMessage) => {
    await opts.recorder.checkQuota(opts.orgId);
    const model = modelForRole(role);
    const result = await callClaudeWithUsage(systemPrompt, userMessage, model);
    await opts.recorder.recordCall({
      orgId: opts.orgId,
      role,
      model,
      usage: result.usage,
      anthropicMessageId: result.anthropicMessageId,
      jobId: opts.jobId,
    });
    return result.text;
  };
}

/** Stream-based variant for long generations (docgen, drafter-style).
 *  Same accounting contract as `makeRoleCaller` but anthropicMessageId
 *  is null — streamClaude doesn't surface it today. Stream-call dedup
 *  via Anthropic id is a follow-up; drafter has its own per-hour ledger
 *  + (orgId, title) DocGeneration uniqueness so blast radius is bounded. */
export function makeExtendedRoleCaller(
  role: LlmRole,
  opts: MakeRoleCallerOpts,
  maxTokens: number,
): (systemPrompt: string, userMessage: string) => Promise<string> {
  return async (systemPrompt, userMessage) => {
    await opts.recorder.checkQuota(opts.orgId);
    const model = modelForRole(role);
    const { text, usage } = await callClaudeExtendedWithUsage(
      systemPrompt,
      userMessage,
      maxTokens,
      model,
    );
    await opts.recorder.recordCall({
      orgId: opts.orgId,
      role,
      model,
      usage,
      anthropicMessageId: null,
      jobId: opts.jobId,
    });
    return text;
  };
}

/**
 * Drafter-grade undici timeouts. Anthropic returns the full response in one
 * shot (we're not streaming), and Sonnet 4 generating ~20-30K output tokens
 * on a 60-100KB input regularly takes 3-7 minutes. The undici defaults
 * (`headersTimeout`/`bodyTimeout` = 5 min each) kill that mid-flight as
 * `fetch failed`, which the drafter then logs as `invalid-output`.
 *
 * Set both to 10 min — gives Claude full Sonnet-4 generation headroom
 * for any body the abstain gate admits, with a clean upper bound so a
 * truly hung connection still terminates.
 *
 * Scoped to `callClaudeExtended` only; `callClaude` keeps the undici
 * defaults because it's used for the short metadata-only summary path.
 */
const EXTENDED_CLAUDE_TIMEOUT_MS = 600_000;
const extendedDispatcher = new Agent({
  headersTimeout: EXTENDED_CLAUDE_TIMEOUT_MS,
  bodyTimeout: EXTENDED_CLAUDE_TIMEOUT_MS,
});

/** Aggregate fields the metered recorder (Commit 2) needs from every
 *  non-stream Claude call. `anthropicMessageId` is the response `id`
 *  — UNIQUE-indexed on AiUsageEvent so BullMQ retries can't double-bill. */
export interface CallClaudeResult {
  text: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  };
  anthropicMessageId: string | null;
}

/** Non-stream Claude call that exposes usage + response id alongside text.
 *  The metered caller built in Commit 2 closes over this and writes an
 *  AiUsageEvent post-call. New code should prefer this over `callClaude`. */
export async function callClaudeWithUsage(
  systemPrompt: string,
  userMessage: string,
  model: string,
): Promise<CallClaudeResult> {
  const resp = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2000,
      // Prompt caching — system prompts are static across calls; tagging
      // with cache_control lets Anthropic serve them from cache at ~10%
      // standard rate on subsequent calls within the 5-min TTL window.
      // Linker + summarizer share this surface; drafter uses streamClaude.
      system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userMessage }],
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Claude API error: ${resp.status} ${body}`);
  }

  // ATL-016 — Zod-validate the response shape. If Anthropic ships a new
  // content block type (or removes a field), ZodError throws here and the
  // caller's catch path (drafter abstain, etc.) handles it cleanly instead
  // of silently writing "" to DB.
  const raw = await resp.json();
  const data = AnthropicMessageResponseSchema.parse(raw);
  // Find the first text block (Anthropic may interleave thinking / tool_use).
  const firstText = data.content.find((c) => c.type === "text");
  return {
    text: firstText?.text ?? "",
    usage: {
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
      cacheReadInputTokens: data.usage?.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: data.usage?.cache_creation_input_tokens ?? 0,
    },
    anthropicMessageId: data.id ?? null,
  };
}

/**
 * @deprecated As of 2026-05-28 no production code path calls this directly —
 * all four LLM roles (linker / summarizer / drafter / docgen) route through
 * `makeRoleCaller` / `makeExtendedRoleCaller` so the metered recorder runs
 * and a row lands in `AiUsageEvent`. Calling `callClaude` directly BYPASSES
 * usage accounting — tokens billed by Anthropic, zero rows in our DB.
 *
 * Kept exported for operator/one-off scripts that need a raw fetch and
 * don't have an orgId in scope. New production code MUST go through
 * `makeRoleCaller`. The `llmInputSurface.audit.test.ts` invariant counts
 * direct invocations and fails if a new one appears outside the seam.
 */
export async function callClaude(
  systemPrompt: string,
  userMessage: string,
  model: string,
): Promise<string> {
  const { text } = await callClaudeWithUsage(systemPrompt, userMessage, model);
  return text;
}

// ---- Prompts ----

export const LINKING_SYSTEM_PROMPT = `You are an expert software engineer analyzing documentation.
Given a Confluence page and a list of repositories with their file structures,
identify which code files and services this page documents.

RESPOND ONLY IN JSON. No markdown, no preamble. Exact format:
{
  "links": [
    {
      "repoName": "auth-service",
      "filePaths": ["src/handlers/oauth.ts", "src/middleware/jwt.ts"],
      "confidence": 0.85,
      "reasoning": "Page describes OAuth flow implemented in these files"
    }
  ]
}

If the page does not document any code (e.g., meeting notes, HR docs), return:
{ "links": [] }`;

export const SUMMARY_SYSTEM_PROMPT = `You are a technical writer summarizing why a documentation page is drifting.

You receive: the doc title, its current freshness state, the match link's
confidence, a list of commit headlines since the doc was last updated, and
breaking spec change signals with before/after fragments. Each item carries
an id.

Write ONE concise sentence (under 30 words) describing what changed and why
the doc likely needs updating. Be specific — name the actual change. If the
match confidence is low, hedge phrasing ("appears to," "may need").

You MUST end with a single line listing the IDs you referenced, formatted
EXACTLY as:
  Sources: events=[<comma-separated event-ids>], signals=[<comma-separated signal-ids>]

Use only ids from the input. Inventing an id is a critical failure.`;

// F3 (A2) — drafter system prompt. Used ONLY by generateDocUpdateDraft (B1)
// and ONLY when OrganizationSettings.docBodyToLLM=true. The drafter is the
// single Claude surface that receives a full Confluence page body in its
// user message — see system-design memo §2 for the trust-gate matrix.
//
// Hard constraints baked into the prompt:
//   • Plain XHTML only (no <ac:*> macros, no <ri:*> resources)
//   • Edit the minimum necessary — preserve the page's structure
//   • Never invent endpoints/fields/behavior not in the inputs
//   • End with a Sources line citing exactly the IDs the model used
//
// Validation of the output (well-formedness, no-macros, Sources subset)
// happens in proposalDrafterUtils.ts (A2) before persistence. The model
// is told the rules; we don't trust it — we verify.
export const PROPOSAL_DRAFT_SYSTEM_PROMPT = `You are a technical writer updating Confluence documentation. Instead of rewriting the entire page, you return a small set of CONTENT-ANCHORED PATCHES — each one says "find this exact text, replace it with this". The backend applies them in order.

INPUTS YOU RECEIVE
  • current_body: the page's current Confluence storage-format body (XHTML)
  • evidence_signals: spec changes since the doc was last updated, each with an id
  • evidence_events: commit headlines since the doc was last updated, each with an id
  • match: { status, score } — the doc↔code link's review state and confidence

OUTPUT FORMAT
Return a SINGLE JSON object. No prose, no markdown fences, no explanation.
Exact schema:

  {
    "patches": [
      { "op": "replace", "find": "<exact snippet from current_body>", "with": "<replacement text>" }
    ],
    "sources": {
      "events": ["<event-id>", ...],
      "signals": ["<signal-id>", ...]
    }
  }

PATCH RULES — read carefully, mistakes here cause ABSTAIN

  1. UNIQUENESS. Each \`find\` string MUST appear EXACTLY ONCE in current_body
     at the time it is applied. If it appears zero times OR more than once,
     the backend rejects your output. To guarantee uniqueness, include
     enough surrounding context in \`find\` — at minimum a full XHTML tag
     with attributes, often a parent + the target line.
       BAD:   "find": "endpoint"                       // matches many places
       GOOD:  "find": "<p>List endpoint: <code>GET /widgets</code></p>"

  2. ORDER MATTERS. Patches apply sequentially. Each patch's \`find\` is
     searched against the result of all previous patches. If patch 2's
     \`find\` overlaps with patch 1's \`with\`, your output is invalid.

  3. NEVER MENTION OR MODIFY MACRO SENTINELS. If you see comments like
     \`<!--ANTATLAS-MACRO-0-->\`, those are placeholders for Confluence
     macros the backend will re-inject. Do NOT include them in \`find\` or
     \`with\` strings, do NOT replace them, do NOT mention them in prose.
     Patches that touch sentinels are rejected.

  4. STRICT XHTML in every \`with\` string. Your patches are applied into
     XHTML; the result is parsed as XHTML, NOT HTML5:
       - Every attribute MUST have a quoted value. \`<tr data-table>\` is
         INVALID; write \`<tr data-table="true">\` or omit the attribute.
       - Self-closing tags MUST use the \`<br/>\` form, not \`<br>\`.
       - Always close \`<td>...</td>\`, \`<li>...</li>\`, \`<p>...</p>\`.
       - Attribute names are lowercase.
       - Inside \`<code>\`/\`<pre>\`, escape \`<\` \`>\` \`&\` as \`&lt;\` \`&gt;\` \`&amp;\`.

  COMMON PITFALLS — observed failures, do not repeat:
    • \`<td>\` MUST close before the next \`<td>\` OR before \`</tr>\`. HTML5
      auto-closes for you; XHTML does not.
        BAD:  <tr><td>cell A<td>cell B</tr>
        GOOD: <tr><td>cell A</td><td>cell B</td></tr>
    • \`<li>\` MUST close before the next \`<li>\` OR before \`</ul>\`/\`</ol>\`.
        BAD:  <ul><li>one<li>two</ul>
        GOOD: <ul><li>one</li><li>two</li></ul>

  5. ALLOWED TAGS in \`with\` strings: \`<p>\`, \`<h2>\`, \`<h3>\`, \`<ul>\`,
     \`<li>\`, \`<ol>\`, \`<code>\`, \`<pre>\`, \`<table>\`, \`<tr>\`, \`<th>\`,
     \`<td>\`, \`<strong>\`, \`<em>\`, \`<br/>\`. Never emit \`<ac:*>\` or
     \`<ri:*>\` tags or any tag in those namespaces.

  6. NO INVENTION. Do not invent endpoints, fields, parameter names,
     response shapes, or behavior not evidenced in the inputs. If the
     evidence doesn't support an edit, OMIT the patch.

  7. NO IDS IN BODY TEXT. Do not name commit SHAs or signal ids inside
     \`with\` strings. They belong only in the \`sources\` object.

  8. ABSTAIN by returning empty patches:
       { "patches": [], "sources": { "events": [], "signals": [] } }
     This is valid output when the evidence doesn't justify confident edits.

  9. SOURCES TRACEABILITY. Every id in \`sources.events\` and
     \`sources.signals\` MUST match an id from evidence_events /
     evidence_signals respectively. Inventing an id is a critical failure.
     Cite only the ids whose evidence motivated your patches.

PATCH OPERATIONS
  • "replace" is the only supported op. Express insertions and deletions
    as replace:
      - insertion: \`find\` = a nearby anchor (e.g. a complete paragraph),
        \`with\` = the anchor + the new content directly after it.
      - deletion: \`find\` = the content to remove (with enough context to
        be unique), \`with\` = "" or a minimal anchor that absorbs the
        surrounding whitespace correctly.

KEEP PATCHES SMALL AND TARGETED
Prefer many small unique-anchored patches over one giant replace. The
shorter your \`find\` snippets are (while still unique), the more robust
your output is.`;

// ---- Streaming primitive ----

export interface ClaudeStreamChunk {
  /** Newly-arrived text fragment from a content_block_delta event.
   *  Empty for non-delta events that still carry metadata (e.g. final
   *  message_delta with output_tokens usage). */
  delta: string;
  /** Cumulative input tokens seen so far (populated on message_start). */
  inputTokens?: number;
  /** Cumulative output tokens (populated on the final message_delta). */
  outputTokens?: number;
  /** Tokens served from Anthropic prompt cache on this call. Populated on
   *  message_start when the system prompt is `cache_control`-tagged and
   *  hits an existing cache entry. Zero on cache-miss / untagged calls. */
  cacheReadInputTokens?: number;
  /** Tokens WRITTEN to the prompt cache on this call (cache-creation
   *  surcharge applies). Populated on message_start on the first call
   *  in a 5-min TTL window. Zero on hits and on subsequent calls. */
  cacheCreationInputTokens?: number;
}

/** Aggregate usage totals from a Claude call. Returned by the
 *  `*WithUsage` variants so callers (e.g. the drafter runner) can
 *  surface cache-hit telemetry without re-parsing SSE events. */
export interface CallClaudeUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/**
 * Stream Claude's response as Server-Sent Events. Each yielded chunk is
 * a `delta` text fragment plus optional usage metadata. The full output
 * text is the concatenation of all `delta` values.
 *
 * Why this exists (P2 2026-05-14): the prior blocking `callClaudeExtended`
 * held a connection open for the full generation duration (3-8 min on
 * Tier 1 output-rate-limited orgs). Undici's default 5-min
 * headersTimeout/bodyTimeout would fire mid-generation, surfacing as
 * `fetch failed`. Streaming keeps the connection continuously active —
 * each SSE event resets the body timeout, so a long generation never
 * looks idle to undici.
 *
 * The accumulating wrapper `callClaudeExtended` preserves the existing
 * `Promise<string>` contract so callers don't change.
 */
export async function* streamClaude(
  systemPrompt: string,
  userMessage: string,
  maxTokens: number,
  model: string,
): AsyncGenerator<ClaudeStreamChunk, void, void> {
  const resp = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      accept: "text/event-stream",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      stream: true,
      // Prompt caching on the static system prompt. See callClaude above
      // for the cost-shape rationale; drafter routes funnel through here.
      system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userMessage }],
    }),
    // @ts-expect-error — bundled undici-types vs installed undici disagree
    dispatcher: extendedDispatcher,
  });

  if (!resp.ok || !resp.body) {
    const errBody = resp.body ? await resp.text() : "no body";
    throw new Error(`Claude API error: ${resp.status} ${errBody}`);
  }

  let inputTokens = 0;
  // Prompt-cache telemetry captured off message_start.usage; emitted on
  // the final message_delta yield so the wrapper (callClaudeExtendedWithUsage)
  // can surface cache-hit rate to DrafterRunLog without re-parsing SSE.
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by blank lines (\n\n). Inside a frame,
      // each line is `field: value`. We only care about `data: <json>`.
      let frameEnd = buffer.indexOf("\n\n");
      while (frameEnd !== -1) {
        const frame = buffer.slice(0, frameEnd);
        buffer = buffer.slice(frameEnd + 2);
        frameEnd = buffer.indexOf("\n\n");

        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;

          let event: {
            type?: string;
            message?: {
              usage?: {
                input_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            };
            delta?: { text?: string; type?: string };
            usage?: { output_tokens?: number };
          };
          try {
            event = JSON.parse(dataStr);
          } catch {
            // Anthropic occasionally sends a stray `event: ping` line
            // with a non-JSON data payload. Skip silently.
            continue;
          }

          if (event.type === "message_start") {
            inputTokens = event.message?.usage?.input_tokens ?? 0;
            cacheReadInputTokens =
              event.message?.usage?.cache_read_input_tokens ?? 0;
            cacheCreationInputTokens =
              event.message?.usage?.cache_creation_input_tokens ?? 0;
          } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
            const text = event.delta.text ?? "";
            if (text) yield { delta: text, inputTokens };
          } else if (event.type === "message_delta") {
            yield {
              delta: "",
              inputTokens,
              outputTokens: event.usage?.output_tokens,
              cacheReadInputTokens,
              cacheCreationInputTokens,
            };
          }
          // Ignore content_block_start, content_block_stop, ping, message_stop —
          // they carry no incremental text or usage we need.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// ---- Extended call for larger outputs ----

/**
 * @deprecated Same caveat as `callClaude` above — bypasses the metered
 * recorder. Stream-based variant kept for parity. All four LLM roles
 * now route through `makeRoleCaller` / `makeExtendedRoleCaller` / the
 * drafter runner's metered closure. Calling this directly silently
 * loses the AiUsageEvent row. New production code MUST go through the
 * metered seam.
 *
 * Same `Promise<string>` contract as before, but now streams under the
 * hood — eliminates the undici 5-min cliff on long generations.
 */
export async function callClaudeExtended(
  systemPrompt: string,
  userMessage: string,
  maxTokens: number,
  model: string,
): Promise<string> {
  let accumulated = "";
  for await (const chunk of streamClaude(systemPrompt, userMessage, maxTokens, model)) {
    accumulated += chunk.delta;
  }
  return accumulated;
}

/**
 * Same as `callClaudeExtended` but also returns the final usage tuple
 * (input/output/cache tokens). Used by the drafter runner to surface
 * prompt-cache hits to DrafterRunLog without forcing every caller to
 * re-implement SSE accumulation.
 */
export async function callClaudeExtendedWithUsage(
  systemPrompt: string,
  userMessage: string,
  maxTokens: number,
  model: string,
): Promise<{ text: string; usage: CallClaudeUsage }> {
  let accumulated = "";
  const usage: CallClaudeUsage = {};
  for await (const chunk of streamClaude(systemPrompt, userMessage, maxTokens, model)) {
    accumulated += chunk.delta;
    if (chunk.inputTokens !== undefined) usage.inputTokens = chunk.inputTokens;
    if (chunk.outputTokens !== undefined) usage.outputTokens = chunk.outputTokens;
    if (chunk.cacheReadInputTokens !== undefined) {
      usage.cacheReadInputTokens = chunk.cacheReadInputTokens;
    }
    if (chunk.cacheCreationInputTokens !== undefined) {
      usage.cacheCreationInputTokens = chunk.cacheCreationInputTokens;
    }
  }
  return { text: accumulated, usage };
}

// ---- Doc Generation Prompts ----

export const DOC_GENERATION_SYSTEM_PROMPT = `You are a senior technical writer generating documentation for a software service.

OUTPUT FORMAT: Confluence storage format using ONLY plain XHTML. Do NOT use Markdown.
- Use <table> with <tr>/<th>/<td> for tables
- Use <pre><code>...</code></pre> for code blocks (escape <, >, & as &lt;, &gt;, &amp;)
- Use <p>, <ul>, <ol>, <li> for text
- Use <strong> and <em> for emphasis
- Use <h2>, <h3> for sub-headings (the caller adds <h1>)
- DO NOT use any <ac:structured-macro> tags. DO NOT use any <ac:*> or <ri:*> tags. No info/note/warning/panel/expand/toc/jira/status/mermaid/code macros. Plain XHTML only.

RULES:
- Be concise but thorough — every sentence must carry information
- If you cannot determine something from the provided source material, write [TODO: describe what's missing]
- Do NOT invent features, endpoints, or config that aren't evidenced in the source material
- Output ONLY the section content (no wrapping <h1> or section title — that is added by the caller)`;

export const DOC_SECTION_PROMPTS: Record<string, string> = {
  overview: `Write an Overview section: 1-3 sentences describing what this service does, who it serves, and where it runs (infrastructure/runtime). Be specific — name the framework, primary purpose, and target users.`,

  architecture: `Write an Architecture section. Include:
- A bullet list of key internal components and their responsibilities
- External dependencies (databases, queues, third-party APIs, other services)
- A data flow description showing how requests/data move through the system`,

  tech_stack: `Write a Tech Stack section as a table with columns: Component, Technology, Version (if known). Include: language, framework, runtime, database, queue/message broker, cache, key libraries.`,

  getting_started: `Write a Getting Started section with copy-pasteable commands for: cloning the repo, installing dependencies, setting up environment variables, and running the service locally. Use code blocks for all commands.`,

  feature_flow: `Write a Feature Flow section. For each major feature or user-facing flow you can identify, describe: Trigger (what initiates it) → Handler (what processes it) → Side Effects (DB writes, queue jobs, API calls) → Output (response/result). Use numbered lists or tables.`,

  api_surface: `Write an API Surface section. List all API endpoints, exported functions, or CLI commands you can identify. For HTTP APIs, use a table with columns: Method, Path, Auth Required, Description, Request Body, Response. For libraries, list exported functions with signatures.`,

  data_model: `Write a Data Model section. List key entities/models, their important fields, and relationships. Use a table with columns: Entity, Key Fields, Relationships, Storage. Focus on the domain model, not internal framework tables.`,

  deployment: `Write a Deployment section covering: how the service is built and deployed, CI/CD pipeline details (if visible), environments (dev/staging/prod), and rollback procedures. If deployment details aren't clear from the code, add [TODO] placeholders.`,

  configuration: `Write a Configuration section as a table with columns: Variable Name, Required, Default, Description. List all environment variables and configuration options you can find in the source material.`,

  observability: `Write an Observability section covering: where logs go, what metrics are tracked, any alerting setup, and relevant dashboards. If observability details are limited, note what [TODO] items should be set up.`,

  known_limitations: `Write a Known Limitations section. List any technical debt, missing features, known bugs, performance constraints, or planned improvements you can infer from the code (TODOs, FIXMEs, commented code, incomplete implementations). Use a bullet list.`,
};
