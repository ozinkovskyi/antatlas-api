import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

const dismissSchema = z.object({ reason: z.string().min(1) });

export async function proposalsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/proposals — list open proposals for the org.
    app.get<{ Querystring: { matchId?: string; status?: "open" | "dismissed" | "applied" } }>(
      "/api/v1/proposals",
      async (request, reply) => {
        const { matchId, status } = request.query;
        const proposals = await prisma.docUpdateProposal.findMany({
          where: {
            orgId: request.org.id,
            ...(matchId ? { matchId } : {}),
            status: status ?? "open",
          },
          orderBy: { createdAt: "desc" },
          include: {
            docSource: { select: { id: true, title: true, url: true } },
            match: { select: { id: true, status: true, repoId: true, specId: true, serviceId: true } },
          },
        });
        return reply.send({ proposals });
      },
    );

    // POST /api/v1/proposals/:id/dismiss — close a proposal with a reason.
    app.post<{ Params: { id: string }; Body: { reason: string } }>(
      "/api/v1/proposals/:id/dismiss",
      async (request, reply) => {
        const body = dismissSchema.parse(request.body ?? {});
        const proposal = await prisma.docUpdateProposal.findUnique({
          where: { id: request.params.id },
        });
        if (!proposal || proposal.orgId !== request.org.id) {
          throw new NotFoundError("Proposal not found");
        }
        const updated = await prisma.docUpdateProposal.update({
          where: { id: proposal.id },
          data: { status: "dismissed", dismissedReason: body.reason },
        });
        return reply.send(updated);
      },
    );
  });
}
