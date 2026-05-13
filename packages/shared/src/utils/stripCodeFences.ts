// J2 — strip markdown code fences from LLM output before JSON.parse.
//
// Claude (and other models) sometimes wrap JSON responses in markdown
// fences even when the system prompt asks for raw JSON:
//
//   ```json
//   {"links": [...]}
//   ```
//
// JSON.parse on that string throws "Unexpected token '`'" — the worker
// log showed this firing on real linkDocsToCode runs against cc_api.
// We strip the fences defensively at the caller, BEFORE parsing.
//
// Pure function. Idempotent: bare JSON passes through unchanged.

const FENCE_PREFIX_RE = /^\s*```(?:json|JSON|js|javascript|ts|typescript)?\s*\n/;
const FENCE_SUFFIX_RE = /\n\s*```\s*$/;

export function stripCodeFences(input: string): string {
  if (input.length === 0) return input;
  let out = input;
  if (FENCE_PREFIX_RE.test(out)) {
    out = out.replace(FENCE_PREFIX_RE, "");
  }
  if (FENCE_SUFFIX_RE.test(out)) {
    out = out.replace(FENCE_SUFFIX_RE, "");
  }
  return out;
}
