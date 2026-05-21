import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  DATABASE_URL: z.string(),

  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6379),

  GITHUB_APP_ID: z.string(),
  GITHUB_APP_PRIVATE_KEY: z.string(),

  CONFLUENCE_CLIENT_ID: z.string(),
  CONFLUENCE_CLIENT_SECRET: z.string(),

  ANTHROPIC_API_KEY: z.string(),
  ENCRYPTION_KEY: z.string().length(64),

  // P3.C.3 — production-rollout safety net for the retention reaper.
  // When RETENTION_DRY_RUN=true, the nightly sweep replaces every
  // deleteMany with count() — same WHERE clauses, no destructive write.
  // OPS_SLACK_WEBHOOK_URL (optional) receives a per-org summary while
  // dry-run is active so operators can verify the would-be counts before
  // flipping the flag off and enabling real deletes.
  RETENTION_DRY_RUN: z
    .union([z.literal("true"), z.literal("false"), z.literal("")])
    .transform((v) => v === "true")
    .default("false"),
  OPS_SLACK_WEBHOOK_URL: z.string().url().optional(),

  // Local-dev safety net for missing GitHub webhook delivery to localhost.
  // When true, the worker registers a recurring scheduler entry that re-
  // enqueues INGEST_REPOS for every connected repo every
  // LOCAL_POLLING_INTERVAL_SECONDS. Idempotent against webhooks (repo_change_events
  // is uniquely keyed on commitSha). Off in deployed-dev and prod.
  ENABLE_LOCAL_POLLING_FALLBACK: z
    .union([z.literal("true"), z.literal("false"), z.literal("")])
    .transform((v) => v === "true")
    .default("false"),
  LOCAL_POLLING_INTERVAL_SECONDS: z
    .string()
    .default("60")
    .transform((v) => Math.max(15, parseInt(v, 10) || 60)),

  // Deploy-skew watchdog. When enabled, the worker periodically polls
  // /api/v1/health/worker to compare the API's gitSha against its own.
  // After SKEW_TOLERANCE_SECONDS of CONTINUOUS mismatch it process.exit(1)s,
  // letting the orchestrator restart it from the current image. Defensive:
  // network failures DO NOT count as skew — the mismatch must be positively
  // observed (api.gitSha returned and differs from local). Off by default;
  // first prod rollout should run with this OFF + alerts ON to observe
  // baseline skew patterns before enabling auto-restart.
  ENABLE_DEPLOY_SKEW_WATCHDOG: z
    .union([z.literal("true"), z.literal("false"), z.literal("")])
    .transform((v) => v === "true")
    .default("false"),
  SKEW_TOLERANCE_SECONDS: z
    .string()
    .default("300")
    .transform((v) => Math.max(60, parseInt(v, 10) || 300)),
  SKEW_CHECK_INTERVAL_SECONDS: z
    .string()
    .default("60")
    .transform((v) => Math.max(15, parseInt(v, 10) || 60)),
  // URL the watchdog hits for the gitSha check. Defaults to local-host
  // single-process dev; prod sets this to the internal API URL.
  API_HEALTH_URL: z.string().url().default("http://localhost:3001"),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.errors.map((e) => `  ${e.path.join(".")}: ${e.message}`).join("\n");
  throw new Error(`Missing or invalid environment variables:\n${missing}`);
}

export const config = result.data;
