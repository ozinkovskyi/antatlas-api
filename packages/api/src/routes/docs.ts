import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { JOBS, enqueue, deriveJobId } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { docGenerationQueue } from "../services/queue.service.js";

import { prisma } from "../lib/prisma.js";

const generateDocsBodySchema = z.object({
  spaceId: z.string(),
  parentPageId: z.string().optional(),
  serviceNodeIds: z.array(z.string()).optional(),
  dryRun: z.boolean().optional(),
});

export async function docsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // POST /api/v1/docs/generate — trigger doc generation for services
    app.post("/api/v1/docs/generate", async (request, reply) => {
      const body = generateDocsBodySchema.parse(request.body);

      // Validate space belongs to org
      const space = await prisma.confluenceSpace.findFirst({
        where: { id: body.spaceId, orgId: request.org.id },
      });
      if (!space) return reply.code(400).send({ error: "Confluence space not found for this organization" });

      // Duplicate guard — reject if generation is already running
      const activeGen = await prisma.docGeneration.findFirst({
        where: { orgId: request.org.id, status: "generating" },
      });
      if (activeGen) return reply.code(409).send({ error: "Doc generation already in progress" });

      await enqueue(
        docGenerationQueue,
        JOBS.GENERATE_DOCS,
        {
          orgId: request.org.id,
          spaceId: body.spaceId,
          parentPageId: body.parentPageId,
          serviceNodeIds: body.serviceNodeIds,
          // Default to publishing for real. The worker's own default is
          // dry-run as a defensive safety net for internal/test callers,
          // but a dashboard click is an explicit "publish" intent — without
          // this default the user generates in dry-run, the worker marks
          // DocGeneration as "created" (no Confluence page), the
          // Undocumented row hides on `created`, and the doc disappears
          // into a void. Callers can still pass dryRun:true explicitly.
          dryRun: body.dryRun ?? false,
        },
        {
          request,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.GENERATE_DOCS,
              orgId: request.org.id,
              spaceId: body.spaceId,
            }),
          },
        },
      );

      return reply.code(202).send({ status: "generation_started" });
    });

    // GET /api/v1/docs/coverage — doc coverage per service
    app.get("/api/v1/docs/coverage", async (request, reply) => {
      const serviceNodes = await prisma.serviceNode.findMany({
        where: { orgId: request.org.id },
        orderBy: { name: "asc" },
      });

      const docGens = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id },
      });

      const docGenMap = new Map(docGens.map((d) => [d.serviceNodeId, d]));

      const services = serviceNodes.map((node) => {
        const gen = docGenMap.get(node.id);
        return {
          serviceNodeId: node.id,
          name: node.name,
          repoId: node.repoId,
          hasDoc: gen?.status === "created" || gen?.status === "skipped",
          docStatus: gen?.status ?? null,
          confluencePageId: gen?.confluencePageId ?? null,
          generatedAt: gen?.generatedAt?.toISOString() ?? null,
        };
      });

      const documented = services.filter((s) => s.hasDoc).length;

      return reply.send({
        services,
        summary: {
          total: services.length,
          documented,
          missing: services.length - documented,
          coveragePercent: services.length > 0 ? Math.round((documented / services.length) * 100) : 0,
        },
      });
    });

    // GET /api/v1/docs/generations — list doc generation records
    app.get("/api/v1/docs/generations", async (request, reply) => {
      const generations = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id },
        orderBy: { updatedAt: "desc" },
      });

      return reply.send({ generations });
    });
  });
}
