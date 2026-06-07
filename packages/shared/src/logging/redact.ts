// ATL-014 — Single source of truth for pino redact paths. Every
// process (api, worker, future mcp per ADR-005) imports from here so
// the redaction surface stays singular — a new secret-bearing field
// is added once and every logger inherits the rule.
//
// Pino redact uses fast-redact under the hood. Paths use dot-notation
// with `*` for "any property at this level". Censoring is permanent —
// the redacted value never serialises. The strings here are the
// minimal safe-by-default surface; per-process loggers can extend.
//
// Audited against the shape of: BullMQ job payloads, Fastify requests
// (incl. headers), Anthropic response logging, GitHub/Confluence
// integration payloads. Do NOT remove a path without ADR-grade review.
export const REDACT_PATHS = [
  // Bearer / API tokens regardless of where they nest.
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.apiKey",
  "*.secret",
  "*.password",
  "*.privateKey",
  // OAuth token columns from integrations.* tables — encrypted at rest
  // but DO NOT leak the ciphertext into logs either.
  "*.encryptedTokens",
  "*.encryptedAccessToken",
  "*.encryptedRefreshToken",
  // Request body / response body — contain user input + doc content
  // that the freshness chain has already classified as sensitive.
  // Specific routes can opt OUT by logging an explicit log line.
  // Pino's `*.body` only matches NESTED body keys (e.g. `req.body`).
  // Top-level `body: {...}` (used by manual `log.info({body}, msg)`)
  // needs its own entry — we list both.
  "body",
  "*.body",
  // Webhook signing secrets used to verify GitHub/Confluence
  // payloads — never log the secret used for verification.
  "*.webhookSecret",
  // Fastify request headers — Bearer auth, Clerk cookie, etc.
  "headers.authorization",
  "headers.cookie",
  "headers['x-clerk-auth']",
  "headers['svix-signature']",
  "headers['x-hub-signature-256']",
] as const;
