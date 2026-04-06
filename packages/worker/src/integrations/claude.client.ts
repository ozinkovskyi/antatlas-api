import { config } from "../config.js";

const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-sonnet-4-20250514";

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

export const SUMMARY_SYSTEM_PROMPT = `You are a technical writer. Given a list of code commits
that changed since a documentation page was last updated, write ONE sentence
summarizing what changed and why the documentation might need updating.

Be specific. Mention the actual feature/change, not generic "code was updated."
Keep it under 30 words.`;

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

OUTPUT FORMAT: Confluence storage format (XHTML). Do NOT use Markdown.
- Use <table> with <tr>/<th>/<td> for tables
- Use <ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[...]]></ac:plain-text-body></ac:structured-macro> for code blocks
- Use <p>, <ul>, <ol>, <li> for text
- Use <strong> and <em> for emphasis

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
- A data flow description showing how requests/data move through the system
If enough information is available, include a Mermaid diagram wrapped in:
<ac:structured-macro ac:name="mermaid"><ac:plain-text-body><![CDATA[graph TD; ...]]></ac:plain-text-body></ac:structured-macro>`,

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
