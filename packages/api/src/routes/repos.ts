import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError, JOBS, SYNC_STATUS } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { githubQueue, validateIngestReposPayload } from "../services/queue.service.js";

const prisma = new PrismaClient();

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

    // DELETE /api/v1/repos/:id — remove repo and all its data
    app.delete<{ Params: { id: string } }>("/api/v1/repos/:id", async (request, reply) => {
      const repo = await prisma.repository.findFirst({
        where: { id: request.params.id, orgId: request.org.id },
      });
      if (!repo) throw new NotFoundError("Repository not found");

      await prisma.repository.delete({ where: { id: repo.id } });
      return reply.code(204).send();
    });

    // POST /api/v1/repos/:id/sync — trigger re-ingestion for a single repo
    app.post<{ Params: { id: string } }>("/api/v1/repos/:id/sync", async (request, reply) => {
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
      await githubQueue.add(JOBS.INGEST_REPOS, enqueuePayload);

      return reply.code(202).send({ status: "sync_started", syncJobId: syncJob.id });
    });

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
