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

        const [items, total, confluenceConn] = await Promise.all([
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
                  docCodeRefs: {
                    select: { file: { select: { repo: { select: { name: true } } } } },
                    take: 1,
                    where: { fileId: { not: null } },
                  },
                },
              },
            },
          }),
          prisma.freshnessScore.count({ where }),
          prisma.confluenceConnection.findUnique({
            where: { orgId: request.org.id },
            select: { siteUrl: true },
          }),
        ]);

        const siteUrl = confluenceConn?.siteUrl ?? "";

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
            repoName: item.page.docCodeRefs[0]?.file?.repo?.name ?? null,
            siteUrl,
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

    // GET /api/v1/freshness/needs-review — docs generated as draft, not yet published
    app.get("/api/v1/freshness/needs-review", async (request, reply) => {
      const generations = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id, status: "created", repoId: { not: null } },
        select: {
          id: true,
          title: true,
          confluencePageId: true,
          spaceId: true,
          repoId: true,
          serviceNodeId: true,
          generatedAt: true,
        },
      });

      // Exclude any whose Confluence page has already been published (status = "current")
      const cfPageIds = generations.map((g) => g.confluencePageId).filter(Boolean) as string[];
      const publishedPages = cfPageIds.length > 0
        ? await prisma.confluencePage.findMany({
            where: { confluencePageId: { in: cfPageIds }, status: "current" },
            select: { confluencePageId: true },
          })
        : [];
      const publishedSet = new Set(publishedPages.map((p) => p.confluencePageId));

      const drafts = generations.filter((g) => !g.confluencePageId || !publishedSet.has(g.confluencePageId));

      const repoIds = [...new Set(drafts.map((g) => g.repoId).filter(Boolean) as string[])];
      const spaceIds = [...new Set(drafts.map((g) => g.spaceId).filter(Boolean) as string[])];

      const [repos, spaces, confluenceConn] = await Promise.all([
        repoIds.length > 0
          ? prisma.repository.findMany({ where: { id: { in: repoIds } }, select: { id: true, name: true, fullName: true, language: true } })
          : [],
        spaceIds.length > 0
          ? prisma.confluenceSpace.findMany({ where: { id: { in: spaceIds } }, select: { id: true, key: true, name: true } })
          : [],
        prisma.confluenceConnection.findUnique({ where: { orgId: request.org.id }, select: { siteUrl: true } }),
      ]);

      const repoMap = new Map(repos.map((r) => [r.id, r]));
      const spaceMap = new Map(spaces.map((s) => [s.id, s]));
      const siteUrl = confluenceConn?.siteUrl ?? "";

      return reply.send({
        items: drafts.map((gen) => {
          const repo = gen.repoId ? repoMap.get(gen.repoId) : null;
          const space = gen.spaceId ? spaceMap.get(gen.spaceId) : null;
          return {
            id: gen.id,
            title: gen.title,
            repoName: repo?.name ?? null,
            repoFullName: repo?.fullName ?? null,
            language: repo?.language ?? null,
            serviceNodeId: gen.serviceNodeId,
            confluencePageId: gen.confluencePageId,
            spaceKey: space?.key ?? null,
            spaceName: space?.name ?? null,
            siteUrl,
            generatedAt: gen.generatedAt?.toISOString() ?? null,
          };
        }),
      });
    });

    // GET /api/v1/freshness/undocumented — repos/services with no Confluence doc linked
    app.get("/api/v1/freshness/undocumented", async (request, reply) => {
      // Find repoIds that are already documented (have at least one DocCodeRef)
      const documentedRefs = await prisma.docCodeRef.findMany({
        where: { repoId: { not: null }, page: { space: { orgId: request.org.id } } },
        select: { repoId: true },
        distinct: ["repoId"],
      });
      const documentedRepoIds = documentedRefs.map((r) => r.repoId).filter(Boolean) as string[];

      // Also exclude repos with a doc generation in progress or already created (shown in needs-review tab)
      const activeGenerations = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id, status: { in: ["pending", "generating", "created"] }, repoId: { not: null } },
        select: { repoId: true },
        distinct: ["repoId"],
      });
      const generatingRepoIds = activeGenerations.map((g) => g.repoId).filter(Boolean) as string[];
      const excludedRepoIds = [...new Set([...documentedRepoIds, ...generatingRepoIds])];

      // Find repos with no DocCodeRef and no active/created generation
      const undocumentedRepos = await prisma.repository.findMany({
        where: {
          orgId: request.org.id,
          ...(excludedRepoIds.length > 0 ? { id: { notIn: excludedRepoIds } } : {}),
        },
        select: { id: true, name: true, fullName: true, language: true },
        orderBy: { name: "asc" },
      });

      // Match service nodes by repoId first, then fall back to fullName in metadata
      // (repoIds on service nodes may be stale after repo re-ingestion)
      const allServiceNodes = await prisma.serviceNode.findMany({
        where: { orgId: request.org.id },
        select: { id: true, repoId: true, metadata: true },
      });

      const repoIdToServiceNode = new Map(allServiceNodes.map((n) => [n.repoId, n.id]));
      const fullNameToServiceNode = new Map(
        allServiceNodes.map((n) => {
          const meta = n.metadata as Record<string, unknown> | null;
          return [meta?.repoFullName as string | undefined, n.id];
        }).filter(([k]) => k != null) as [string, string][]
      );

      return reply.send({
        services: undocumentedRepos.map((repo) => ({
          id: repo.id,
          name: repo.name,
          fullName: repo.fullName,
          language: repo.language,
          serviceNodeId:
            repoIdToServiceNode.get(repo.id) ??
            fullNameToServiceNode.get(repo.fullName) ??
            null,
        })),
      });
    });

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
