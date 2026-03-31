import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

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
