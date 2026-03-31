import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { NotFoundError } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

export async function architectureRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/architecture
    app.get("/api/v1/architecture", async (request, reply) => {
      const [nodes, edges] = await Promise.all([
        prisma.serviceNode.findMany({
          where: { orgId: request.org.id },
          select: {
            id: true,
            name: true,
            repoId: true,
            basePath: true,
            fileCount: true,
            healthScore: true,
            metadata: true,
          },
        }),
        prisma.serviceEdge.findMany({
          where: {
            sourceNode: { orgId: request.org.id },
          },
          select: {
            id: true,
            sourceNodeId: true,
            targetNodeId: true,
            edgeType: true,
            weight: true,
          },
        }),
      ]);

      return reply.send({ nodes, edges });
    });

    // GET /api/v1/architecture/:nodeId
    app.get<{ Params: { nodeId: string } }>(
      "/api/v1/architecture/:nodeId",
      async (request, reply) => {
        const node = await prisma.serviceNode.findFirst({
          where: { id: request.params.nodeId, orgId: request.org.id },
          include: {
            edgesOut: { include: { targetNode: { select: { name: true } } } },
            edgesIn: { include: { sourceNode: { select: { name: true } } } },
          },
        });

        if (!node) throw new NotFoundError("Service node not found");

        return reply.send({ node });
      },
    );
  });
}
