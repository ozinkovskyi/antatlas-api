import Fastify from "fastify";
import { clerkPlugin } from "@clerk/fastify";
import rateLimit from "@fastify/rate-limit";
import { createLogger } from "@antatlas/shared";
import { config } from "./config.js";
import { corsPlugin } from "./plugins/cors.js";
import { authPlugin } from "./plugins/auth.js";
import { errorHandlerPlugin } from "./plugins/errorHandler.js";
import { observabilityPlugin } from "./plugins/observability.js";
import { healthRoutes } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { orgsRoutes } from "./routes/orgs.js";
import { githubRoutes } from "./routes/github.js";
import { reposRoutes } from "./routes/repos.js";
import { confluenceRoutes } from "./routes/confluence.js";
import { freshnessRoutes } from "./routes/freshness.js";
import { architectureRoutes } from "./routes/architecture.js";
import { trailsRoutes } from "./routes/trails.js";
import { settingsRoutes } from "./routes/settings.js";
import { docsRoutes } from "./routes/docs.js";
import { matchesRoutes } from "./routes/matches.js";
import { proposalsRoutes } from "./routes/proposals.js";
import { auditRoutes } from "./routes/audit.js";
import { clerkWebhookRoutes } from "./routes/clerkWebhook.js";
import { teamRoutes } from "./routes/team.js";
import { usageRoutes } from "./routes/usage.js";
import { usageEventsRoutes } from "./routes/usageEvents.js";
import { featureTogglesRoutes } from "./routes/featureToggles.js";

export async function buildServer() {
  // ATL-014 — Fastify v5 expects a pre-instantiated logger under
  // `loggerInstance` (passing it via `logger:` is rejected at runtime).
  // The shared factory keeps redaction + base bindings in one place.
  const fastify = Fastify({
    loggerInstance: createLogger("api"),
  });

  // ATL-014 — observability hook fires BEFORE auth so /health and
  // webhook receivers still get a requestId. Auth / orgContext run on
  // scoped routes downstream and decorate request.userId / request.org
  // before the onResponse hook reads them.
  await fastify.register(observabilityPlugin);

  // Plugins — clerkPlugin must be registered before authPlugin
  await fastify.register(corsPlugin);
  // hookName: "onRequest" ensures request.auth is set before our authenticate hook runs
  await fastify.register(clerkPlugin, {
    secretKey: config.CLERK_SECRET_KEY,
    publishableKey: config.CLERK_PUBLISHABLE_KEY,
    hookName: "onRequest",
  });
  await fastify.register(authPlugin);

  // Phase 5 — global rate limit. Webhook routes are excluded via the
  // `allowList` (Clerk fires bursts on bulk invite; Svix signature is
  // the auth there, not rate limiting). Key by Clerk userId when set
  // (`request.userId` from authPlugin), else by IP. 300 req/min per
  // user accommodates dashboard polling: useConfluenceLastSync runs at
  // 1s cadence during an active pipeline (60/min from one hook alone)
  // + useGitHubLastSync at 3s + several other queries refresh in
  // parallel. 60 was too tight by design — fixed 2026-06-08 after
  // legitimate throttling masked the chain status from the UI.
  await fastify.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
    keyGenerator: (req: { userId?: string; ip: string }) =>
      req.userId ?? req.ip,
    allowList: (req: { url: string }) =>
      req.url.startsWith("/api/v1/webhooks/"),
  });

  await fastify.register(errorHandlerPlugin);

  // Routes
  await fastify.register(healthRoutes);
  await fastify.register(meRoutes);
  await fastify.register(orgsRoutes);
  await fastify.register(githubRoutes);
  await fastify.register(reposRoutes);
  await fastify.register(confluenceRoutes);
  await fastify.register(freshnessRoutes);
  await fastify.register(architectureRoutes);
  await fastify.register(trailsRoutes);
  await fastify.register(settingsRoutes);
  await fastify.register(docsRoutes);
  await fastify.register(matchesRoutes);
  await fastify.register(proposalsRoutes);
  await fastify.register(auditRoutes);
  await fastify.register(clerkWebhookRoutes);
  await fastify.register(teamRoutes);
  await fastify.register(usageRoutes);
  await fastify.register(usageEventsRoutes);
  await fastify.register(featureTogglesRoutes);

  return fastify;
}
