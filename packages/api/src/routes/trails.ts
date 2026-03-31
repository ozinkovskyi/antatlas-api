import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

const trailsQuerySchema = z.object({
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(20),
  repoId: z.string().optional(),
});

export async function trailsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/trails — paginated PR impact feed (last 30 days)
    app.get<{ Querystring: z.infer<typeof trailsQuerySchema> }>(
      "/api/v1/trails",
      async (request, reply) => {
        const query = trailsQuerySchema.parse(request.query);
        const skip = (query.page - 1) * query.pageSize;
        const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

        const where = {
          orgId: request.org.id,
          prMergedAt: { gte: since },
          ...(query.repoId ? { repoId: query.repoId } : {}),
        };

        const [items, total] = await Promise.all([
          prisma.trailEvent.findMany({
            where,
            skip,
            take: query.pageSize,
            orderBy: { prMergedAt: "desc" },
            include: { repo: { select: { fullName: true } } },
          }),
          prisma.trailEvent.count({ where }),
        ]);

        return reply.send({
          items: items.map((item) => ({
            id: item.id,
            prNumber: item.prNumber,
            prTitle: item.prTitle,
            prAuthor: item.prAuthor,
            prMergedAt: item.prMergedAt.toISOString(),
            blastRadius: item.blastRadius,
            repoFullName: item.repo.fullName,
            affectedServices: item.affectedServices,
            affectedDocs: item.affectedDocs,
          })),
          total,
          page: query.page,
          pageSize: query.pageSize,
          hasMore: skip + items.length < total,
        });
      },
    );

    // GET /api/v1/trails/:id
    app.get<{ Params: { id: string } }>("/api/v1/trails/:id", async (request, reply) => {
      const trail = await prisma.trailEvent.findFirst({
        where: { id: request.params.id, orgId: request.org.id },
        include: { repo: { select: { fullName: true, defaultBranch: true } } },
      });

      if (!trail) throw new NotFoundError("Trail event not found");

      return reply.send({
        ...trail,
        prMergedAt: trail.prMergedAt.toISOString(),
        createdAt: trail.createdAt.toISOString(),
        repoFullName: trail.repo.fullName,
      });
    });
  });
}
