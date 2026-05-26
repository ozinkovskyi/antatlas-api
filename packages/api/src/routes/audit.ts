import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { orgContext } from "../middleware/orgContext.js";
import { resolveClerkUsers } from "../services/clerkUsers.service.js";

const prisma = new PrismaClient();

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  provider: z.string().optional(),
  result: z.enum(["ok", "empty", "error"]).optional(),
  jobName: z.string().optional(),
  // ISO date strings; clamp to a reasonable window
  since: z.string().optional(),
  until: z.string().optional(),
});

export async function auditRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/audit/source-fetches — every raw-content read AntAtlas has
    // performed for this org, with bytes/duration/result. Customer-visible so
    // the "we don't keep raw content" claim is verifiable.
    app.get<{ Querystring: z.infer<typeof querySchema> }>(
      "/api/v1/audit/source-fetches",
      async (request, reply) => {
        const q = querySchema.parse(request.query);
        const skip = (q.page - 1) * q.pageSize;

        const since = q.since ? new Date(q.since) : undefined;
        const until = q.until ? new Date(q.until) : undefined;

        const where = {
          orgId: request.org.id,
          ...(q.provider ? { provider: q.provider } : {}),
          ...(q.result ? { result: q.result } : {}),
          ...(q.jobName ? { jobName: q.jobName } : {}),
          ...(since || until
            ? {
                fetchedAt: {
                  ...(since ? { gte: since } : {}),
                  ...(until ? { lte: until } : {}),
                },
              }
            : {}),
        };

        const [items, total] = await Promise.all([
          prisma.sourceFetchAudit.findMany({
            where,
            skip,
            take: q.pageSize,
            orderBy: { fetchedAt: "desc" },
          }),
          prisma.sourceFetchAudit.count({ where }),
        ]);

        return reply.send({
          items: items.map((row) => ({
            id: row.id,
            jobId: row.jobId,
            jobName: row.jobName,
            provider: row.provider,
            resource: row.resource,
            bytes: row.bytes,
            durationMs: row.durationMs,
            result: row.result,
            errorMessage: row.errorMessage,
            fetchedAt: row.fetchedAt,
            retainedUntil: row.retainedUntil,
          })),
          total,
          page: q.page,
          pageSize: q.pageSize,
        });
      },
    );

    // B2 — GET /api/v1/audit/events — surface the OrgAuditEvent log
    // (A7) so the Settings activity panel can render "who did what".
    // Reads are scoped to the resolved org by orgContext, joined with
    // Clerk display names via B1's resolver.
    const eventsQuerySchema = z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20),
      // Filter by action prefix (e.g. `settings.` matches every settings.* event).
      actionPrefix: z.string().optional(),
      // ISO date string.
      since: z.string().optional(),
    });

    app.get<{ Querystring: z.infer<typeof eventsQuerySchema> }>(
      "/api/v1/audit/events",
      async (request, reply) => {
        const q = eventsQuerySchema.parse(request.query);
        const where: {
          orgId: string;
          createdAt?: { gte: Date };
          action?: { startsWith: string };
        } = { orgId: request.org.id };
        if (q.since) {
          const parsed = new Date(q.since);
          if (!Number.isNaN(parsed.getTime())) {
            where.createdAt = { gte: parsed };
          }
        }
        if (q.actionPrefix) {
          where.action = { startsWith: q.actionPrefix };
        }
        const [rows, total] = await Promise.all([
          prisma.orgAuditEvent.findMany({
            where,
            orderBy: { createdAt: "desc" },
            skip: (q.page - 1) * q.pageSize,
            take: q.pageSize,
          }),
          prisma.orgAuditEvent.count({ where }),
        ]);
        const names = await resolveClerkUsers(rows.map((r) => r.userId));
        const items = rows.map((r) => ({
          id: r.id,
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          metadata: r.metadata,
          createdAt: r.createdAt,
          actor: r.userId
            ? {
                clerkUserId: r.userId,
                displayName: names.get(r.userId)?.displayName ?? r.userId,
              }
            : null,
        }));
        return reply.send({ items, total, page: q.page, pageSize: q.pageSize });
      },
    );
  });
}
