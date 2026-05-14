import { Agent } from "undici";
import { config } from "../config.js";

const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-sonnet-4-20250514";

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

export async function callClaude(systemPrompt: string, userMessage: string): Promise<string> {
  const resp = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 2000,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Claude API error: ${resp.status} ${body}`);
  }

  const data = (await resp.json()) as {
    content: Array<{ type: string; text: string }>;
  };
  return data.content[0]?.text ?? "";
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
export const PROPOSAL_DRAFT_SYSTEM_PROMPT = `You are a technical writer updating Confluence documentation in storage format (XHTML).

INPUTS YOU RECEIVE
  • current_body: the page's current Confluence storage-format body (XHTML)
  • evidence_signals: spec changes since the doc was last updated, each with an id
  • evidence_events: commit headlines since the doc was last updated, each with an id
  • match: { status, score } — the doc↔code link's review state and confidence

OUTPUT RULES
  1. Return the UPDATED full body in plain XHTML. Use only these tags:
     <p>, <h2>, <h3>, <ul>, <li>, <ol>, <code>, <pre>, <table>, <tr>, <th>, <td>,
     <strong>, <em>, <br/>.
     NEVER emit <ac:*> macros, <ri:*> resource tags, or any tag in the ac: or
     ri: namespace. If the current_body contains macros, leave them out of
     your output entirely — that's a signal you should ABSTAIN by returning
     the body unchanged with empty Sources.

     STRICT XHTML — your output is parsed as XHTML, NOT HTML5. Violations
     cause us to reject your output and abstain:
       - Every attribute MUST have a quoted value. \`<tr data-table>\` is
         INVALID; write \`<tr data-table="true">\` or omit the attribute.
         HTML5-style boolean attributes (no value) are FORBIDDEN.
       - Every tag MUST close explicitly. Use \`<br/>\` not \`<br>\`. Always
         close \`<td>...</td>\`, \`<li>...</li>\`, \`<p>...</p>\`, etc.
       - Attribute names are lowercase.
       - Inside <code>/<pre>, escape literal \`<\`, \`>\`, and \`&\` as
         \`&lt;\`, \`&gt;\`, \`&amp;\`.

  2. PRESERVE every section, heading, paragraph, and table that does NOT need
     to change. Edit minimum lines. Do NOT rewrite paragraphs gratuitously.
  3. Do not invent endpoints, fields, parameter names, response shapes, or
     behavior that isn't evidenced in the inputs.
  4. If a section refers to something that was removed/renamed per the
     evidence, update it in plain prose. Do not name commit SHAs or signal
     ids in the body — those belong in the Sources line only.
  5. If you have low confidence that an edit improves the doc, OMIT the
     edit. Returning the body unchanged with empty Sources is a valid output.

OUTPUT FORMAT
You MUST end with EXACTLY one line listing the input ids you used:
  Sources: events=[<comma-separated event-ids>], signals=[<comma-separated signal-ids>]

The Sources footer must reference ONLY ids from the inputs. Inventing an id
is a critical failure. If you made no changes, output the body verbatim
followed by:
  Sources: events=[], signals=[]`;

// ---- Extended call for larger outputs ----

export async function callClaudeExtended(
  systemPrompt: string,
  userMessage: string,
  maxTokens = 4096,
): Promise<string> {
  const resp = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    }),
    // Drafter-grade dispatcher with extended timeouts (see top of file).
    // `dispatcher` is Node.js's undici extension; @types/node bundles its
    // own `undici-types` copy that conflicts with our installed `undici`
    // package, so we cast around the type-system disagreement. Runtime
    // accepts the Agent — fetch IS undici under the hood.
    // @ts-expect-error — bundled undici-types vs installed undici disagree
    dispatcher: extendedDispatcher,
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Claude API error: ${resp.status} ${body}`);
  }

  const data = (await resp.json()) as {
    content: Array<{ type: string; text: string }>;
  };
  return data.content[0]?.text ?? "";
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
