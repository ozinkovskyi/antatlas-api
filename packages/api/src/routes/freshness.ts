import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

const pagesQuerySchema = z.object({
  score: z.enum(["fresh", "drifting", "stale", "dead"]).optional(),
  spaceKey: z.string().optional(),
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(20),
  sortBy: z.enum(["staleDays", "computedAt"]).default("staleDays"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export async function freshnessRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/freshness/summary
    app.get("/api/v1/freshness/summary", async (request, reply) => {
      const grouped = await prisma.freshnessScore.groupBy({
        by: ["score"],
        where: { orgId: request.org.id },
        _count: { id: true },
      });

      const summary = { fresh: 0, drifting: 0, stale: 0, dead: 0 };
      for (const row of grouped) {
        const key = row.score as keyof typeof summary;
        if (key in summary) {
          summary[key] = row._count.id;
        }
      }

      return reply.send(summary);
    });

    // GET /api/v1/freshness/pages
    app.get<{ Querystring: z.infer<typeof pagesQuerySchema> }>(
      "/api/v1/freshness/pages",
      async (request, reply) => {
        const query = pagesQuerySchema.parse(request.query);
        const skip = (query.page - 1) * query.pageSize;

        const where = {
          orgId: request.org.id,
          ...(query.score ? { score: query.score } : {}),
          ...(query.spaceKey
            ? { page: { space: { key: query.spaceKey } } }
            : {}),
        };

        const [items, total] = await Promise.all([
          prisma.freshnessScore.findMany({
            where,
            skip,
            take: query.pageSize,
            orderBy: { [query.sortBy]: query.order },
            include: {
              page: {
                select: {
                  title: true,
                  confluencePageId: true,
                  space: { select: { key: true, name: true } },
                },
              },
            },
          }),
          prisma.freshnessScore.count({ where }),
        ]);

        return reply.send({
          items: items.map((item) => ({
            id: item.id,
            pageId: item.pageId,
            pageTitle: item.page.title,
            confluencePageId: item.page.confluencePageId,
            score: item.score,
            staleDays: item.staleDays,
            spaceKey: item.page.space.key,
            spaceName: item.page.space.name,
            docLastUpdatedAt: item.docLastUpdatedAt?.toISOString() ?? null,
            codeLastChangedAt: item.codeLastChangedAt?.toISOString() ?? null,
            computedAt: item.computedAt.toISOString(),
          })),
          total,
          page: query.page,
          pageSize: query.pageSize,
          hasMore: skip + items.length < total,
        });
      },
    );

    // GET /api/v1/freshness/pages/:id
    app.get<{ Params: { id: string } }>(
      "/api/v1/freshness/pages/:id",
      async (request, reply) => {
        const freshnessRow = await prisma.freshnessScore.findFirst({
          where: { pageId: request.params.id, orgId: request.org.id },
          include: {
            page: {
              select: {
                title: true,
                confluencePageId: true,
                space: { select: { key: true, name: true } },
              },
            },
          },
        });

        if (!freshnessRow) throw new NotFoundError("Freshness score not found");

        return reply.send({
          id: freshnessRow.id,
          pageId: freshnessRow.pageId,
          pageTitle: freshnessRow.page.title,
          confluencePageId: freshnessRow.page.confluencePageId,
          score: freshnessRow.score,
          staleDays: freshnessRow.staleDays,
          spaceKey: freshnessRow.page.space.key,
          spaceName: freshnessRow.page.space.name,
          docLastUpdatedAt: freshnessRow.docLastUpdatedAt?.toISOString() ?? null,
          codeLastChangedAt: freshnessRow.codeLastChangedAt?.toISOString() ?? null,
          changeSummary: freshnessRow.changeSummary,
          relatedCommits: freshnessRow.relatedCommits,
          computedAt: freshnessRow.computedAt.toISOString(),
        });
      },
    );
  });
}
