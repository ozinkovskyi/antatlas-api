import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { Redis } from "ioredis";
import { encrypt, JOBS } from "@antatlas/shared";
import { config } from "../config.js";
import {
  generateStateToken,
  generateAuthUrl,
  exchangeCodeForTokens,
  getCloudId,
} from "../services/confluence.service.js";
import { confluenceQueue } from "../services/queue.service.js";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();
const redis = new Redis({ host: config.REDIS_HOST, port: config.REDIS_PORT });
const STATE_TTL_SECONDS = 600; // 10 minutes

export async function confluenceRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/confluence/auth-url
    app.get("/api/v1/confluence/auth-url", async (request, reply) => {
      const state = generateStateToken();
      await redis.setex(`confluence_state:${state}`, STATE_TTL_SECONDS, request.org.id);
      const url = generateAuthUrl(state);
      return reply.send({ url });
    });

    // GET /api/v1/confluence/spaces
    app.get("/api/v1/confluence/spaces", async (request, reply) => {
      const spaces = await prisma.confluenceSpace.findMany({
        where: { orgId: request.org.id },
        select: { id: true, confluenceSpaceId: true, key: true, name: true, type: true },
        orderBy: { name: "asc" },
      });
      return reply.send({ spaces });
    });

  });

  // GET /api/v1/confluence/status — auth only, no orgContext (returns connected:false if no org)
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.get("/api/v1/confluence/status", async (request, reply) => {
      const org = await prisma.organization.findFirst({ where: { createdByClerkUserId: request.userId } });
      if (!org) return reply.send({ connected: false });

      const connection = await prisma.confluenceConnection.findUnique({
        where: { orgId: org.id },
        select: {
          id: true,
          siteUrl: true,
          lastSyncedAt: true,
          syncStage: true,
          syncStartedAt: true,
          syncFinishedAt: true,
          syncError: true,
        },
      });

      return reply.send({
        connected: !!connection,
        ...(connection
          ? {
              siteUrl: connection.siteUrl,
              lastSyncedAt: connection.lastSyncedAt,
              syncStage: connection.syncStage,
              syncStartedAt: connection.syncStartedAt,
              syncFinishedAt: connection.syncFinishedAt,
              syncError: connection.syncError,
            }
          : {}),
      });
    });
  });

  // GET /api/v1/confluence/callback — OAuth redirect, no Clerk JWT (browser flow)
  fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/api/v1/confluence/callback",
    async (request, reply) => {
      const { code, state, error } = request.query;

      if (error) {
        fastify.log.warn({ error }, "Confluence OAuth denied by user");
        return reply.redirect(`${config.FRONTEND_URL}/settings?confluence_error=${encodeURIComponent(error)}`);
      }

      if (!code || !state) {
        return reply.code(400).send({ error: "Missing code or state parameter" });
      }

      // Validate state token from Redis
      const orgId = await redis.get(`confluence_state:${state}`);
      if (!orgId) {
        return reply.code(400).send({ error: "Invalid or expired state token" });
      }
      await redis.del(`confluence_state:${state}`);

      try {
        const tokens = await exchangeCodeForTokens(code);
        const resource = await getCloudId(tokens.access_token);

        const tokenExpiresAt = new Date(Date.now() + tokens.expires_in * 1000);
        const encryptedAccess = encrypt(tokens.access_token, config.ENCRYPTION_KEY);
        const encryptedRefresh = encrypt(tokens.refresh_token, config.ENCRYPTION_KEY);

        const existing = await prisma.confluenceConnection.findUnique({ where: { orgId }, select: { id: true } });

        await prisma.confluenceConnection.upsert({
          where: { orgId },
          create: {
            orgId,
            cloudId: resource.id,
            siteUrl: resource.url,
            accessToken: encryptedAccess,
            refreshToken: encryptedRefresh,
            tokenExpiresAt,
            scopes: tokens.scope.split(" "),
          },
          update: {
            cloudId: resource.id,
            siteUrl: resource.url,
            accessToken: encryptedAccess,
            refreshToken: encryptedRefresh,
            tokenExpiresAt,
            scopes: tokens.scope.split(" "),
          },
        });

        await confluenceQueue.add(JOBS.INGEST_CONFLUENCE, { orgId });

        // Reconnect from settings → go back to settings; fresh connect → continue onboarding
        const redirectTo = existing
          ? `${config.FRONTEND_URL}/dashboard/settings?confluence_reconnected=true`
          : `${config.FRONTEND_URL}/onboarding?confluence_connected=true`;
        return reply.redirect(redirectTo);
      } catch (err) {
        fastify.log.error({ err }, "Confluence OAuth callback failed");
        return reply.redirect(`${config.FRONTEND_URL}/onboarding?confluence_error=callback_failed`);
      }
    },
  );
}
