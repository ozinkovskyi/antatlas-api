import type { FastifyInstance } from "fastify";
import { FreshnessSkipReason, MatchStatus } from "@prisma/client";
import { z } from "zod";
import { NotFoundError, JOBS, SYNC_STATUS, enqueue, deriveJobId } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { githubQueue, validateIngestReposPayload } from "../services/queue.service.js";
import { recordAuditEvent } from "../lib/audit.js";

import { prisma } from "../lib/prisma.js";

const repoFilesQuerySchema = z.object({
  extension: z.string().optional(),
  isDoc: z.coerce.boolean().optional(),
});

export async function reposRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/repos
    app.get("/api/v1/repos", async (request, reply) => {
      const repos = await prisma.repository.findMany({
        where: { orgId: request.org.id },
        orderBy: { updatedAt: "desc" },
        select: {
          id: true,
          name: true,
          fullName: true,
          defaultBranch: true,
          language: true,
          fileCount: true,
          lastSyncedAt: true,
          updatedAt: true,
        },
      });

      return reply.send({ repos });
    });

    // GET /api/v1/repos/:id
    app.get<{ Params: { id: string } }>("/api/v1/repos/:id", async (request, reply) => {
      const repo = await prisma.repository.findFirst({
        where: { id: request.params.id, orgId: request.org.id },
      });

      if (!repo) throw new NotFoundError("Repository not found");

      return reply.send({ repo });
    });

    // GET /api/v1/repos/:id/diagnostics — "Why isn't this repo producing
    // proposals?" Aggregates match-status counts, link coverage, and the
    // skip-reason histogram from the most recent sync so the UI can answer
    // the question without anyone reading SQL.
    app.get<{ Params: { id: string } }>(
      "/api/v1/repos/:id/diagnostics",
      async (request, reply) => {
        const orgId = request.org.id;
        const repo = await prisma.repository.findFirst({
          where: { id: request.params.id, orgId },
          select: { id: true, name: true, fullName: true, lastSyncedAt: true },
        });
        if (!repo) throw new NotFoundError("Repository not found");

        // Most recent SyncJob for this repo bounds the "last sync" skip query.
        // syncJobId isn't currently threaded through the freshness payload, so
        // we attribute skip events by a time window (occurredAt >= startedAt).
        // Trade-off: concurrent syncs for the same repo would interleave, but
        // SyncJob currently enforces one ACTIVE per repo (repos.ts:71–75) so
        // overlap is bounded to the gap between two sequential runs.
        const lastSyncJob = await prisma.syncJob.findFirst({
          where: { orgId, OR: [{ repoId: repo.id }, { scope: "org" }] },
          orderBy: { startedAt: "desc" },
          select: { id: true, startedAt: true, completedAt: true, status: true },
        });

        const [matchGroups, refRows, pagesWithoutDocSource, skipGroups] = await Promise.all([
          prisma.docCodeMatch.groupBy({
            by: ["status"],
            where: { orgId, repoId: repo.id },
            _count: { _all: true },
            orderBy: { status: "asc" },
          }),
          prisma.docCodeRef.groupBy({
            by: ["pageId"],
            where: { repoId: repo.id },
            orderBy: { pageId: "asc" },
          }),
          prisma.confluencePage.count({
            where: { space: { orgId }, docSourceId: null },
          }),
          lastSyncJob
            ? prisma.freshnessSkipEvent.groupBy({
                by: ["reason"],
                where: {
                  orgId,
                  repoId: repo.id,
                  occurredAt: { gte: lastSyncJob.startedAt },
                },
                _count: { _all: true },
                orderBy: { reason: "asc" },
              })
            : Promise.resolve([] as Array<{ reason: FreshnessSkipReason; _count: { _all: number } }>),
        ]);

        const matches: Record<MatchStatus, number> = {
          auto_linked: 0,
          confirmed: 0,
          needs_review: 0,
          rejected: 0,
          deferred: 0,
          unmapped: 0,
        };
        for (const g of matchGroups) {
          matches[g.status as MatchStatus] = g._count._all;
        }

        const lastSyncSkipReasons: Record<FreshnessSkipReason, number> = {
          NO_DOC_SOURCE: 0,
          NO_TRUSTED_MATCH: 0,
          MATCH_UNTRUSTED_MID_COMPUTE: 0,
          NO_RELEVANT_EVENTS: 0,
          NO_TRANSITION: 0,
          DEDUP_OPEN_PROPOSAL: 0,
        };
        for (const g of skipGroups) {
          lastSyncSkipReasons[g.reason as FreshnessSkipReason] = g._count._all;
        }

        return reply.send({
          repo: { id: repo.id, name: repo.name, fullName: repo.fullName, lastSyncedAt: repo.lastSyncedAt },
          matches,
          pagesLinked: refRows.length,
          // Note: org-scoped, not repo-scoped (Confluence ingestion creates pages
          // without docSource when DocSource provisioning fell behind). Surface
          // labelled in the UI to avoid misreading.
          pagesWithoutDocSource,
          lastSyncSkipReasons,
          lastSync: lastSyncJob
            ? {
                id: lastSyncJob.id,
                startedAt: lastSyncJob.startedAt,
                completedAt: lastSyncJob.completedAt,
                status: lastSyncJob.status,
              }
            : null,
        });
      },
    );

    // DELETE /api/v1/repos/:id — remove repo and all its data
    app.delete<{ Params: { id: string } }>("/api/v1/repos/:id", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const repo = await prisma.repository.findFirst({
        where: { id: request.params.id, orgId: request.org.id },
      });
      if (!repo) throw new NotFoundError("Repository not found");

      await prisma.repository.delete({ where: { id: repo.id } });

      // C1 — audit repo deletion. Includes fullName + githubRepoId so an
      // operator can identify the repo later even though the row is gone.
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "repo.deleted",
        entityType: "repository",
        entityId: repo.id,
        metadata: { fullName: repo.fullName, githubRepoId: Number(repo.githubRepoId) },
      });

      return reply.code(204).send();
    });

    // POST /api/v1/repos/:id/sync — trigger re-ingestion for a single repo
    app.post<{ Params: { id: string } }>("/api/v1/repos/:id/sync", { preHandler: requireRole("Approver") }, async (request, reply) => {
      const repo = await prisma.repository.findFirst({
        where: { id: request.params.id, orgId: request.org.id },
        include: { org: { include: { githubConnection: true } } },
      });
      if (!repo) throw new NotFoundError("Repository not found");
      if (!repo.org.githubConnection) return reply.code(400).send({ error: "GitHub not connected" });

      // Duplicate guard — reject if this repo is already being synced
      const existing = await prisma.syncJob.findFirst({
        where: { orgId: request.org.id, repoId: repo.id, status: SYNC_STATUS.ACTIVE },
      });
      if (existing) return reply.code(409).send({ error: "Sync already in progress for this repo" });

      const syncJob = await prisma.syncJob.create({
        data: { orgId: request.org.id, scope: "repo", repoId: repo.id },
      });

      const enqueuePayload = {
        orgId: request.org.id,
        installationId: Number(repo.org.githubConnection.installationId),
        repoIds: [repo.id],
        syncJobId: syncJob.id,
      };
      validateIngestReposPayload(enqueuePayload);
      await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, {
        request,
        opts: {
          jobId: deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: request.org.id }),
        },
      });

      // ATL-049 — explicit action log for the repo refresh trigger.
      request.log.info(
        {
          action: "repo.refresh",
          orgId: request.org.id,
          repoId: repo.id,
          syncJobId: syncJob.id,
        },
        "Repo refresh requested",
      );

      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "repo.sync.requested",
        entityType: "repository",
        entityId: repo.id,
        metadata: { fullName: repo.fullName, syncJobId: syncJob.id },
      });

      return reply.code(202).send({ status: "sync_started", syncJobId: syncJob.id });
    });

    // GET /api/v1/repos/:id/sync-runs — recent sync history for the repo,
    // each enriched with a skip-reason histogram so the diagnostics page can
    // show "we ran N syncs, here's what got skipped each time."
    app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
      "/api/v1/repos/:id/sync-runs",
      async (request, reply) => {
        const orgId = request.org.id;
        const limit = Math.min(50, Math.max(1, Number(request.query.limit) || 20));
        const repo = await prisma.repository.findFirst({
          where: { id: request.params.id, orgId },
          select: { id: true },
        });
        if (!repo) throw new NotFoundError("Repository not found");

        const runs = await prisma.syncJob.findMany({
          where: { orgId, OR: [{ repoId: repo.id }, { scope: "org" }] },
          orderBy: { startedAt: "desc" },
          take: limit,
          select: { id: true, startedAt: true, completedAt: true, status: true, scope: true },
        });

        const skipGroups = runs.length
          ? await prisma.freshnessSkipEvent.groupBy({
              by: ["syncJobId", "reason"],
              where: {
                orgId,
                repoId: repo.id,
                // syncJobId isn't currently threaded through the freshness
                // payload, so we attribute by run start time below rather
                // than trust this groupBy alone. The query is kept as a
                // future optimization for when threading lands.
                syncJobId: { in: runs.map((r) => r.id) },
              },
              _count: { _all: true },
              orderBy: [{ syncJobId: "asc" }, { reason: "asc" }],
            })
          : [];

        // Fallback: also pull skip events keyed by time window, since
        // recordSkip currently doesn't tag syncJobId.
        const allSkipsInWindow = runs.length
          ? await prisma.freshnessSkipEvent.findMany({
              where: {
                orgId,
                repoId: repo.id,
                occurredAt: { gte: runs[runs.length - 1].startedAt },
              },
              select: { reason: true, occurredAt: true },
            })
          : [];

        const runsWithSkips = runs.map((run, idx) => {
          const nextStart = idx > 0 ? runs[idx - 1].startedAt : null;
          const tagged = skipGroups.filter((g) => g.syncJobId === run.id);
          const timeWindowed = allSkipsInWindow.filter((s) => {
            if (s.occurredAt < run.startedAt) return false;
            if (nextStart && s.occurredAt >= nextStart) return false;
            return true;
          });
          const histogram: Record<string, number> = {};
          for (const g of tagged) histogram[g.reason] = g._count._all;
          for (const s of timeWindowed) {
            if (!tagged.length) histogram[s.reason] = (histogram[s.reason] ?? 0) + 1;
          }
          return {
            id: run.id,
            scope: run.scope,
            status: run.status,
            startedAt: run.startedAt,
            completedAt: run.completedAt,
            skipReasons: histogram,
          };
        });

        return reply.send({ runs: runsWithSkips });
      },
    );

    // GET /api/v1/repos/:id/files
    app.get<{ Params: { id: string }; Querystring: z.infer<typeof repoFilesQuerySchema> }>(
      "/api/v1/repos/:id/files",
      async (request, reply) => {
        const query = repoFilesQuerySchema.parse(request.query);

        const repo = await prisma.repository.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
          select: { id: true },
        });

        if (!repo) throw new NotFoundError("Repository not found");

        const files = await prisma.file.findMany({
          where: {
            repoId: repo.id,
            ...(query.extension ? { extension: query.extension } : {}),
            ...(query.isDoc !== undefined ? { isDoc: query.isDoc } : {}),
          },
          select: {
            id: true,
            path: true,
            extension: true,
            isDoc: true,
            sizeBytes: true,
            lastCommitDate: true,
            lastCommitAuthor: true,
          },
          orderBy: { path: "asc" },
        });

        return reply.send({ files });
      },
    );
  });
}
