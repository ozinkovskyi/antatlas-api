import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  API_BASE_URL: z.string().default("http://localhost:3001"),
  FRONTEND_URL: z.string().default("http://localhost:5173"),

  // Database
  DATABASE_URL: z.string(),

  // Redis
  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6379),

  // Clerk
  CLERK_SECRET_KEY: z.string(),
  CLERK_PUBLISHABLE_KEY: z.string().optional(),
  // A2 — Svix-signed webhook from Clerk for organizationMembership.*
  // events. Optional in dev so the API still boots without the
  // dashboard integration configured; the route refuses traffic with
  // 503 when the secret is unset.
  CLERK_WEBHOOK_SECRET: z.string().optional(),

  // GitHub App
  GITHUB_APP_ID: z.string(),
  GITHUB_APP_NAME: z.string(),
  GITHUB_APP_PRIVATE_KEY: z.string(),
  GITHUB_CLIENT_ID: z.string(),
  GITHUB_CLIENT_SECRET: z.string(),
  GITHUB_WEBHOOK_SECRET: z.string(),

  // Confluence
  CONFLUENCE_CLIENT_ID: z.string(),
  CONFLUENCE_CLIENT_SECRET: z.string(),
  CONFLUENCE_CALLBACK_URL: z.string(),
  // P2.2 — shared HMAC secret for inbound Confluence REST-API webhooks.
  // Optional in dev so the API still boots without webhook config; the route
  // refuses traffic with a 503 when the secret is unset.
  CONFLUENCE_WEBHOOK_SECRET: z.string().optional(),

  // Anthropic
  ANTHROPIC_API_KEY: z.string(),

  // Encryption
  ENCRYPTION_KEY: z.string().length(64, "ENCRYPTION_KEY must be 64 hex chars (32 bytes)"),

  // F3 (F2) — feature flag gating Confluence write-back. Default off so
  // every environment ships F3a behavior (Approve returns 202 + applying
  // status, no enqueue) until the eval gate (G2) clears. Flip to "true"
  // per the runbook AFTER the readiness script gives a GO across all
  // criteria. Note: env-flag-checked at request time, not boot time —
  // ops can flip without restart, but the worker still needs to be
  // running to drain the queue once enabled.
  ENABLE_CONFLUENCE_DRAFT_WRITEBACK: z
    .union([z.literal("true"), z.literal("false"), z.literal("")])
    .default("false")
    .transform((v) => v === "true"),

  // Ops alerts channel (shared with worker). When set, the API posts a
  // Slack notification on detected deploy-skew between API and worker.
  // Unset → alerts are silent no-ops (local dev).
  OPS_SLACK_WEBHOOK_URL: z.string().url().optional(),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.errors.map((e) => `  ${e.path.join(".")}: ${e.message}`).join("\n");
  throw new Error(`Missing or invalid environment variables:\n${missing}`);
}

export const config = result.data;
export type Config = typeof config;
