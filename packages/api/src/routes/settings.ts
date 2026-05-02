import type { FastifyInstance } from "fastify";
import { PrismaClient, Prisma } from "@prisma/client";
import { z } from "zod";
import {
  NotFoundError,
  encrypt,
  JOBS,
  SYNC_STATUS,
  DEFAULT_FRESHNESS_CONFIG,
  resolveFreshnessConfig,
} from "@antatlas/shared";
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

// P2.4 / P2.5 / P2.6 / P2.7 / P2.10 — body schema for the freshness-config PUT.
// Every field is optional; only sent fields are written. Send `null` (or
// omit the field) to revert a single override back to the shared default.
const FILE_CATEGORIES = ["api", "schema", "doc", "other", "config", "infra", "test"] as const;
const freshnessConfigSchema = z.object({
  categoryWeights: z
    .record(z.enum(FILE_CATEGORIES), z.number().min(0).max(1))
    .nullable()
    .optional(),
  relevanceThreshold: z.number().min(0).max(1).nullable().optional(),
  driftingMaxDays: z.number().int().positive().nullable().optional(),
  noLLMMode: z.boolean().nullable().optional(),
  // P2.7 — retention TTLs in days. Positive integers enable the per-org
  // override; null reverts to the shared default. matchDecisionLog default
  // is "indefinite" → null is the default state.
  retainRepoChangeEventDays: z.number().int().positive().nullable().optional(),
  retainTrailEventDays: z.number().int().positive().nullable().optional(),
  retainSourceFetchAuditDays: z.number().int().positive().nullable().optional(),
  retainMatchDecisionLogDays: z.number().int().positive().nullable().optional(),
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

    // GET /api/v1/settings/freshness-config — current org overrides + the
    // shared defaults so the UI can show "default = 0.4 (using default)" or
    // "custom = 0.6". P2.4 / P2.5 / P2.6 / P2.10.
    app.get("/api/v1/settings/freshness-config", async (request, reply) => {
      const settings = await prisma.organizationSettings.findUnique({
        where: { orgId: request.org.id },
      });
      const resolved = resolveFreshnessConfig(settings);
      return reply.send({
        defaults: DEFAULT_FRESHNESS_CONFIG,
        overrides: settings
          ? {
              categoryWeights: settings.categoryWeights ?? null,
              relevanceThreshold: settings.relevanceThreshold ?? null,
              driftingMaxDays: settings.driftingMaxDays ?? null,
              noLLMMode: settings.noLLMMode,
              // P2.7 — retention TTL overrides.
              retainRepoChangeEventDays: settings.retainRepoChangeEventDays ?? null,
              retainTrailEventDays: settings.retainTrailEventDays ?? null,
              retainSourceFetchAuditDays: settings.retainSourceFetchAuditDays ?? null,
              retainMatchDecisionLogDays: settings.retainMatchDecisionLogDays ?? null,
            }
          : {
              categoryWeights: null,
              relevanceThreshold: null,
              driftingMaxDays: null,
              noLLMMode: false,
              retainRepoChangeEventDays: null,
              retainTrailEventDays: null,
              retainSourceFetchAuditDays: null,
              retainMatchDecisionLogDays: null,
            },
        resolved,
      });
    });

    // PUT /api/v1/settings/freshness-config — write per-org overrides.
    // Only the fields present in the body are written; `null` reverts that
    // field to the shared default.
    app.put("/api/v1/settings/freshness-config", async (request, reply) => {
      const body = freshnessConfigSchema.parse(request.body);
      const data: {
        categoryWeights?: Prisma.InputJsonValue | typeof Prisma.JsonNull;
        relevanceThreshold?: number | null;
        driftingMaxDays?: number | null;
        noLLMMode?: boolean;
        retainRepoChangeEventDays?: number | null;
        retainTrailEventDays?: number | null;
        retainSourceFetchAuditDays?: number | null;
        retainMatchDecisionLogDays?: number | null;
      } = {};
      if ("categoryWeights" in body) {
        data.categoryWeights =
          body.categoryWeights === null
            ? Prisma.JsonNull
            : (body.categoryWeights as unknown as Prisma.InputJsonValue);
      }
      if ("relevanceThreshold" in body) {
        data.relevanceThreshold = body.relevanceThreshold ?? null;
      }
      if ("driftingMaxDays" in body) {
        data.driftingMaxDays = body.driftingMaxDays ?? null;
      }
      if ("noLLMMode" in body && body.noLLMMode !== null) {
        data.noLLMMode = body.noLLMMode;
      }
      // P2.7 — retention TTL passes through. Send positive int to override,
      // null to revert.
      if ("retainRepoChangeEventDays" in body) {
        data.retainRepoChangeEventDays = body.retainRepoChangeEventDays ?? null;
      }
      if ("retainTrailEventDays" in body) {
        data.retainTrailEventDays = body.retainTrailEventDays ?? null;
      }
      if ("retainSourceFetchAuditDays" in body) {
        data.retainSourceFetchAuditDays = body.retainSourceFetchAuditDays ?? null;
      }
      if ("retainMatchDecisionLogDays" in body) {
        data.retainMatchDecisionLogDays = body.retainMatchDecisionLogDays ?? null;
      }

      await prisma.organizationSettings.upsert({
        where: { orgId: request.org.id },
        create: { orgId: request.org.id, ...data },
        update: data,
      });

      const settings = await prisma.organizationSettings.findUnique({
        where: { orgId: request.org.id },
      });
      return reply.send({ resolved: resolveFreshnessConfig(settings) });
    });

    // GET /api/v1/settings/retention/last-run — P3.B.7. Returns the most
    // recent RetentionSweepRun row for the caller's org so the Settings
    // → Data retention panel can show "ran X minutes ago, deleted N rows".
    // Returns null when no sweep has ever run for this org.
    app.get("/api/v1/settings/retention/last-run", async (request, reply) => {
      const row = await prisma.retentionSweepRun.findFirst({
        where: { orgId: request.org.id },
        orderBy: { startedAt: "desc" },
      });
      if (!row) return reply.send(null);
      return reply.send({
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
        durationMs: row.durationMs,
        repoChangeEventDeleted: row.repoChangeEventDeleted,
        trailEventDeleted: row.trailEventDeleted,
        sourceFetchAuditDeleted: row.sourceFetchAuditDeleted,
        matchDecisionLogDeleted: row.matchDecisionLogDeleted,
        errorMessage: row.errorMessage,
      });
    });

    // PUT /api/v1/settings/doc-sources/:id/evergreen — P2.9. Toggle the
    // per-doc evergreen flag. Org-scoped: a request can only flip its own
    // org's docs.
    app.put<{ Params: { id: string }; Body: { evergreen: boolean } }>(
      "/api/v1/settings/doc-sources/:id/evergreen",
      async (request, reply) => {
        const evergreen = z.boolean().parse(request.body?.evergreen);
        const ds = await prisma.docSource.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
          select: { id: true },
        });
        if (!ds) throw new NotFoundError("DocSource not found");
        await prisma.docSource.update({
          where: { id: ds.id },
          data: { evergreen },
        });
        return reply.send({ id: ds.id, evergreen });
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
