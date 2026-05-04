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
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.errors.map((e) => `  ${e.path.join(".")}: ${e.message}`).join("\n");
  throw new Error(`Missing or invalid environment variables:\n${missing}`);
}

export const config = result.data;
