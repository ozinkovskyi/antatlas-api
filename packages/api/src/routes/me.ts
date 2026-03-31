import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

export async function meRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.get("/api/v1/me", async (request, reply) => {
      const org = request.org;
      const githubConnection = await prisma.gitHubConnection.findUnique({
        where: { orgId: org.id },
        select: { id: true, accountLogin: true, accountType: true },
      });
      const confluenceConnection = await prisma.confluenceConnection.findUnique({
        where: { orgId: org.id },
        select: { id: true, siteUrl: true, cloudId: true },
      });

      return reply.send({
        userId: request.userId,
        org: {
          id: org.id,
          name: org.name,
          clerkOrgId: org.clerkOrgId,
        },
        connections: {
          github: githubConnection
            ? { connected: true, accountLogin: githubConnection.accountLogin }
            : { connected: false },
          confluence: confluenceConnection
            ? { connected: true, siteUrl: confluenceConnection.siteUrl }
            : { connected: false },
        },
      });
    });
  });
}
