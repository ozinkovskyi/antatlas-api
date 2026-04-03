import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { NotFoundError, encrypt, JOBS, SYNC_STATUS } from "@antatlas/shared";
import { config } from "../config.js";
import { orgContext } from "../middleware/orgContext.js";
import {
  githubQueue,
  confluenceQueue,
  freshnessQueue,
} from "../services/queue.service.js";

const prisma = new PrismaClient();

const slackSchema = z.object({
  webhookUrl: z.string().url(),
  channelName: z.string().optional(),
});

const championSchema = z.object({
  clerkUserId: z.string(),
  displayName: z.string().min(1),
  email: z.string().email().optional(),
  serviceName: z.string().min(1),
});

export async function settingsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/settings
    app.get("/api/v1/settings", async (request, reply) => {
      const [github, confluence, slack, champions] = await Promise.all([
        prisma.gitHubConnection.findUnique({
          where: { orgId: request.org.id },
          select: { accountLogin: true, accountType: true, createdAt: true, installationId: true },
        }),
        prisma.confluenceConnection.findUnique({
          where: { orgId: request.org.id },
          select: { siteUrl: true, lastSyncedAt: true, scopes: true },
        }),
        prisma.slackConnection.findUnique({
          where: { orgId: request.org.id },
          select: { channelName: true, updatedAt: true },
        }),
        prisma.champion.findMany({
          where: { orgId: request.org.id },
          select: { id: true, clerkUserId: true, displayName: true, email: true, serviceName: true },
        }),
      ]);

      return reply.send({
        github: github ? { connected: true, ...github, installationId: Number(github.installationId) } : { connected: false },
        confluence: confluence ? { connected: true, ...confluence } : { connected: false },
        slack: slack ? { connected: true, channelName: slack.channelName } : { connected: false },
        champions,
      });
    });

    // PUT /api/v1/settings/slack
    app.put("/api/v1/settings/slack", async (request, reply) => {
      const body = slackSchema.parse(request.body);
      const encryptedUrl = encrypt(body.webhookUrl, config.ENCRYPTION_KEY);

      await prisma.slackConnection.upsert({
        where: { orgId: request.org.id },
        create: {
          orgId: request.org.id,
          webhookUrl: encryptedUrl,
          channelName: body.channelName,
        },
        update: { webhookUrl: encryptedUrl, channelName: body.channelName },
      });

      return reply.send({ success: true });
    });

    // POST /api/v1/settings/champions
    app.post("/api/v1/settings/champions", async (request, reply) => {
      const body = championSchema.parse(request.body);

      const champion = await prisma.champion.create({
        data: { orgId: request.org.id, ...body },
      });

      return reply.code(201).send({ champion });
    });

    // DELETE /api/v1/settings/champions/:id
    app.delete<{ Params: { id: string } }>(
      "/api/v1/settings/champions/:id",
      async (request, reply) => {
        const existing = await prisma.champion.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
        });

        if (!existing) throw new NotFoundError("Champion not found");

        await prisma.champion.delete({ where: { id: request.params.id } });
        return reply.code(204).send();
      },
    );

    // POST /api/v1/sync — trigger manual full re-sync
    app.post("/api/v1/sync", async (request, reply) => {
      // Duplicate guard — reject if an org-wide sync is already active
      const existing = await prisma.syncJob.findFirst({
        where: { orgId: request.org.id, scope: "org", status: SYNC_STATUS.ACTIVE },
      });
      if (existing) return reply.code(409).send({ error: "Sync already in progress" });

      const github = await prisma.gitHubConnection.findUnique({
        where: { orgId: request.org.id },
      });
      const confluence = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
      });

      const jobs: string[] = [];

      if (github) {
        const syncJob = await prisma.syncJob.create({
          data: { orgId: request.org.id, scope: "org" },
        });
        await githubQueue.add(JOBS.INGEST_REPOS, {
          orgId: request.org.id,
          installationId: Number(github.installationId),
          syncJobId: syncJob.id,
        });
        jobs.push("github_ingestion");
      }

      if (confluence) {
        await confluenceQueue.add(JOBS.INGEST_CONFLUENCE, { orgId: request.org.id });
        jobs.push("confluence_ingestion");
      }

      if (!github && !confluence) {
        // Nothing connected — just re-score
        await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, { orgId: request.org.id });
        jobs.push("freshness_computation");
      }

      return reply.code(202).send({ status: "sync_started", jobs });
    });
  });
}
