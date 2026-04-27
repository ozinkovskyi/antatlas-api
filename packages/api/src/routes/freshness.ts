import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError, JOBS } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { confluenceQueue } from "../services/queue.service.js";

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
      const [grouped, unknownCount] = await Promise.all([
        prisma.freshnessScore.groupBy({
          by: ["score"],
          where: { orgId: request.org.id },
          _count: { id: true },
        }),
        prisma.docFreshnessState.count({
          where: { orgId: request.org.id, state: "unknown" },
        }),
      ]);

      const summary = { fresh: 0, drifting: 0, stale: 0, dead: 0, unknown: unknownCount };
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
                  status: true,
                  docSourceId: true,
                  space: { select: { key: true, name: true } },
                  docCodeRefs: {
                    select: { refType: true, file: { select: { repo: { select: { name: true } } } } },
                    take: 5,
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

        const docSourceIds = items
          .map((it) => it.page.docSourceId)
          .filter((id): id is string => Boolean(id));
        const freshnessStates = docSourceIds.length
          ? await prisma.docFreshnessState.findMany({
              where: { orgId: request.org.id, docSourceId: { in: docSourceIds } },
              select: { docSourceId: true, state: true, reason: true },
            })
          : [];
        const stateByDocSourceId = new Map(
          freshnessStates.map((s) => [s.docSourceId, { state: s.state, reason: s.reason }]),
        );

        const siteUrl = confluenceConn?.siteUrl ?? "";

        return reply.send({
          items: items.map((item) => {
            const dfs = item.page.docSourceId ? stateByDocSourceId.get(item.page.docSourceId) : undefined;
            return {
              id: item.id,
              pageId: item.pageId,
              pageTitle: item.page.title,
              confluencePageId: item.page.confluencePageId,
              score: item.score,
              state: dfs?.state ?? null,
              reason: dfs?.reason ?? null,
              staleDays: item.staleDays,
              spaceKey: item.page.space.key,
              spaceName: item.page.space.name,
              repoName: item.page.docCodeRefs.find((r) => r.file?.repo)?.file?.repo?.name ?? null,
              isAiGenerated: item.page.docCodeRefs.some((r) => r.refType === "generated"),
              isDraft: item.page.status === "draft",
              siteUrl,
              docLastUpdatedAt: item.docLastUpdatedAt?.toISOString() ?? null,
              codeLastChangedAt: item.codeLastChangedAt?.toISOString() ?? null,
              computedAt: item.computedAt.toISOString(),
            };
          }),
          total,
          page: query.page,
          pageSize: query.pageSize,
          hasMore: skip + items.length < total,
        });
      },
    );

    // GET /api/v1/freshness/undocumented — repos/services with no Confluence doc linked
    app.get("/api/v1/freshness/undocumented", async (request, reply) => {
      // Fetch service nodes first — needed for both exclusion and response mapping
      const allServiceNodes = await prisma.serviceNode.findMany({
        where: { orgId: request.org.id },
        select: { id: true, repoId: true, metadata: true },
      });

      // Find repoIds that are already documented (have at least one DocCodeRef)
      const documentedRefs = await prisma.docCodeRef.findMany({
        where: { repoId: { not: null }, page: { space: { orgId: request.org.id } } },
        select: { repoId: true },
        distinct: ["repoId"],
      });
      const documentedRepoIds = documentedRefs.map((r) => r.repoId).filter(Boolean) as string[];

      // Also exclude repos with a doc generation in progress or already created.
      // Match by repoId directly OR by serviceNodeId→repo (DocGeneration.repoId may be null
      // when ServiceNode.repoId was stale at generation time).
      const activeGenerations = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id, status: { in: ["pending", "generating", "created"] } },
        select: { repoId: true, serviceNodeId: true },
      });
      const generatingRepoIds = activeGenerations.map((g) => g.repoId).filter(Boolean) as string[];

      const activeServiceNodeIds = new Set(
        activeGenerations.map((g) => g.serviceNodeId).filter(Boolean) as string[]
      );
      const serviceNodeRepoIds = allServiceNodes
        .filter((n) => n.repoId && activeServiceNodeIds.has(n.id))
        .map((n) => n.repoId as string);

      const excludedRepoIds = [...new Set([...documentedRepoIds, ...generatingRepoIds, ...serviceNodeRepoIds])];

      // Find repos with no DocCodeRef and no active/created generation
      const undocumentedRepos = await prisma.repository.findMany({
        where: {
          orgId: request.org.id,
          ...(excludedRepoIds.length > 0 ? { id: { notIn: excludedRepoIds } } : {}),
        },
        select: { id: true, name: true, fullName: true, language: true },
        orderBy: { name: "asc" },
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

    // POST /api/v1/freshness/refresh — re-ingest Confluence and recompute freshness
    app.post("/api/v1/freshness/refresh", async (request, reply) => {
      const confluence = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
        select: { id: true, syncStage: true, syncStartedAt: true },
      });
      if (!confluence) return reply.code(400).send({ error: "No Confluence connection found" });

      // Dedup: if a sync is already in flight, return its start time instead of enqueueing a duplicate
      const inFlight = ["ingesting", "linking", "computing"].includes(confluence.syncStage);
      if (inFlight) {
        return reply.code(200).send({
          status: "already_running",
          startedAt: confluence.syncStartedAt,
          stage: confluence.syncStage,
        });
      }

      // Eagerly mark stage so a second click before the worker picks up the job is also dedup'd
      await prisma.confluenceConnection.update({
        where: { orgId: request.org.id },
        data: { syncStage: "ingesting", syncStartedAt: new Date(), syncFinishedAt: null, syncError: null },
      });
      await confluenceQueue.add(JOBS.INGEST_CONFLUENCE, { orgId: request.org.id });
      return reply.code(202).send({ status: "refresh_started" });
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
                docSourceId: true,
                space: { select: { key: true, name: true } },
              },
            },
          },
        });

        if (!freshnessRow) throw new NotFoundError("Freshness score not found");

        const dfs = freshnessRow.page.docSourceId
          ? await prisma.docFreshnessState.findUnique({
              where: {
                orgId_docSourceId: {
                  orgId: request.org.id,
                  docSourceId: freshnessRow.page.docSourceId,
                },
              },
              select: { state: true, reason: true },
            })
          : null;

        return reply.send({
          id: freshnessRow.id,
          pageId: freshnessRow.pageId,
          pageTitle: freshnessRow.page.title,
          confluencePageId: freshnessRow.page.confluencePageId,
          score: freshnessRow.score,
          state: dfs?.state ?? null,
          reason: dfs?.reason ?? null,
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
