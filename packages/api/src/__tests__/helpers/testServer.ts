import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { corsPlugin } from "../../plugins/cors.js";
import { errorHandlerPlugin } from "../../plugins/errorHandler.js";
import { healthRoutes } from "../../routes/health.js";
import { meRoutes } from "../../routes/me.js";
import { orgsRoutes } from "../../routes/orgs.js";
import { githubRoutes } from "../../routes/github.js";
import { reposRoutes } from "../../routes/repos.js";
import { confluenceRoutes } from "../../routes/confluence.js";
import { freshnessRoutes } from "../../routes/freshness.js";
import { architectureRoutes } from "../../routes/architecture.js";
import { trailsRoutes } from "../../routes/trails.js";
import { settingsRoutes } from "../../routes/settings.js";
import { matchesRoutes } from "../../routes/matches.js";
import { proposalsRoutes } from "../../routes/proposals.js";
import { auditRoutes } from "../../routes/audit.js";
import { docsRoutes } from "../../routes/docs.js";
import { clerkWebhookRoutes } from "../../routes/clerkWebhook.js";
import { teamRoutes } from "../../routes/team.js";
import { usageRoutes } from "../../routes/usage.js";
import { usageEventsRoutes } from "../../routes/usageEvents.js";
import { featureTogglesRoutes } from "../../routes/featureToggles.js";

export type AuthMock = {
  getUserId: () => string | null;
  // Sprint item 4 — optional active Clerk org id. Routes/middlewares that
  // use `resolveOrg` (or `orgContext`) will prefer this over "first org owned
  // by user" when set. Default behaviour (function not provided) is unchanged.
  getClerkOrgId?: () => string | null;
};

export async function buildTestServer(auth: AuthMock = { getUserId: () => null }): Promise<FastifyInstance> {
  const fastify = Fastify({ logger: false });

  await fastify.register(corsPlugin);
  // errorHandlerPlugin is fp-wrapped so it sets the error handler on the root instance
  await fastify.register(errorHandlerPlugin);

  // Decorate authenticate directly on root (fp-equivalent for tests)
  fastify.decorate(
    "authenticate",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = auth.getUserId();
      if (!userId) {
        return reply.code(401).send({ error: "UNAUTHORIZED", message: "Unauthorized" });
      }
      const r = request as FastifyRequest & { userId: string; clerkOrgId: string | null };
      r.userId = userId;
      r.clerkOrgId = auth.getClerkOrgId?.() ?? null;
    }
  );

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
  await fastify.register(matchesRoutes);
  await fastify.register(proposalsRoutes);
  await fastify.register(auditRoutes);
  await fastify.register(docsRoutes);
  await fastify.register(clerkWebhookRoutes);
  await fastify.register(teamRoutes);
  await fastify.register(usageRoutes);
  await fastify.register(usageEventsRoutes);
  await fastify.register(featureTogglesRoutes);

  return fastify;
}
