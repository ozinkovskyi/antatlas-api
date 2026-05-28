import Fastify from "fastify";
import { clerkPlugin } from "@clerk/fastify";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { corsPlugin } from "./plugins/cors.js";
import { authPlugin } from "./plugins/auth.js";
import { errorHandlerPlugin } from "./plugins/errorHandler.js";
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
  const fastify = Fastify({
    logger: {
      level: process.env.NODE_ENV === "production" ? "info" : "debug",
      transport:
        process.env.NODE_ENV !== "production"
          ? { target: "pino-pretty", options: { colorize: true } }
          : undefined,
    },
  });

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
  // (`request.userId` from authPlugin), else by IP. 60 req/min per
  // user is generous for dashboard use; runaway scripts get throttled.
  await fastify.register(rateLimit, {
    max: 60,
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
