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

  // Win #15b — LLM model selection per use-case (SOLID, config-driven).
  // Each LLM caller (drafter / linker / summarizer) declares its role via
  // `modelForRole()` in claude.client.ts and gets the configured model.
  // Env-overridable: `LLM_DRAFTER_MODEL=claude-opus-4-7 pnpm dev:worker`
  // swaps the drafter model without code change.
  //
  // Defaults (Claude 4.X family, 2026-05-22):
  //   drafter    → Sonnet 4.6 (strong reasoning for 35KB XHTML rewrites)
  //   linker     → Haiku 4.5  (small JSON output, simple inference)
  //   summarizer → Haiku 4.5  (one-line commit-set summaries)
  LLM_DRAFTER_MODEL: z.string().min(1).default("claude-sonnet-4-6"),
  // Win #16 — adaptive routing target. The drafter orchestrator routes
  // simple proposals (small body, no macros, no breaking signals, strong
  // match) to this model instead of LLM_DRAFTER_MODEL for ~50% latency
  // reduction. Conservative AND-gate keeps Sonnet as the default fallback.
  LLM_DRAFTER_FAST_MODEL: z.string().min(1).default("claude-haiku-4-5-20251001"),
  LLM_LINKER_MODEL: z.string().min(1).default("claude-haiku-4-5-20251001"),
  LLM_SUMMARIZER_MODEL: z.string().min(1).default("claude-haiku-4-5-20251001"),

  // Drafter's match-score gate. Below this value the drafter abstains
  // with "low-confidence" before calling Claude — protects against
  // garbage drafts on weak matches. Auto-link threshold (70) is a
  // different concept; consent + validator already cover bad-content
  // risk so this can sit lower. Default 30 lets pilot setups with
  // moderate match scores actually exercise the drafter.
  LLM_DRAFTER_MATCH_SCORE_THRESHOLD: z
    .string()
    .default("30")
    .transform((v) => {
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n)) return 30;
      return Math.max(0, Math.min(100, n));
    }),
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.errors.map((e) => `  ${e.path.join(".")}: ${e.message}`).join("\n");
  throw new Error(`Missing or invalid environment variables:\n${missing}`);
}

export const config = result.data;
