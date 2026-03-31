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
