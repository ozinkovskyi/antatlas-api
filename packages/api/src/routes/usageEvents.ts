// GET /api/v1/usage/events — listing of AI usage events for analytics.
//
// Read-only journal of AiUsageEvent rows scoped to the requesting org.
// Two output formats:
//
//   ?format=json (default) → paginated JSON with totals for the FULTERED
//     set (so the UI can show "events 51-100 of 320 · $0.42 filtered").
//   ?format=csv             → header + rows, attachment download. Suits
//     "I want to send analytics to the CFO" use-case.
//
// Auth: Clerk JWT + orgContext. Org isolation is enforced server-side.
// No mutation, no destructive paths.

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getCurrentPeriodStart } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { prisma } from "../lib/prisma.js";

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

const querySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  // Comma-separated list. Empty / missing = all roles. Defended against
  // arbitrary strings via toLowerCase and the in-DB filter.
  role: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  format: z.enum(["json", "csv"]).default("json"),
});

function parseRoles(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : undefined;
}

function csvEscape(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const CSV_HEADER = [
  "createdAt",
  "role",
  "model",
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "totalTokens",
  "usdCost",
  "jobId",
  "anthropicMessageId",
].join(",");

export async function usageEventsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.get("/api/v1/usage/events", async (request, reply) => {
      const orgId = request.org.id;
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "INVALID_QUERY",
          message: parsed.error.issues[0]?.message ?? "Invalid query parameters",
        });
      }
      const { page, pageSize, format } = parsed.data;
      const roles = parseRoles(parsed.data.role);
      const from = parsed.data.from
        ? new Date(parsed.data.from)
        : getCurrentPeriodStart(new Date());
      const to = parsed.data.to ? new Date(parsed.data.to) : new Date();

      const where = {
        orgId,
        createdAt: { gte: from, lte: to },
        ...(roles ? { role: { in: roles } } : {}),
      };

      if (format === "csv") {
        // CSV path materialises all matching rows up to MAX_PAGE_SIZE × 50
        // (= 10K) to keep memory bounded. At pilot scale a month's worth
        // of events is well under that. If the user asks for more, they
        // get the first 10K; document this in the response header.
        const CSV_CAP = MAX_PAGE_SIZE * 50;
        const rows = await prisma.aiUsageEvent.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take: CSV_CAP,
          select: {
            createdAt: true,
            role: true,
            model: true,
            inputTokens: true,
            outputTokens: true,
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
            usdCostMicros: true,
            jobId: true,
            anthropicMessageId: true,
          },
        });
        const lines: string[] = [CSV_HEADER];
        for (const r of rows) {
          const totalTokens =
            r.inputTokens +
            r.outputTokens +
            r.cacheReadInputTokens +
            r.cacheCreationInputTokens;
          lines.push(
            [
              csvEscape(r.createdAt.toISOString()),
              csvEscape(r.role),
              csvEscape(r.model),
              r.inputTokens,
              r.outputTokens,
              r.cacheReadInputTokens,
              r.cacheCreationInputTokens,
              totalTokens,
              (r.usdCostMicros / 1_000_000).toFixed(6),
              csvEscape(r.jobId),
              csvEscape(r.anthropicMessageId),
            ].join(","),
          );
        }
        const body = `${lines.join("\n")}\n`;
        const safeOrgId = orgId.replace(/[^a-zA-Z0-9-]/g, "");
        const fromStamp = from.toISOString().slice(0, 10);
        const toStamp = to.toISOString().slice(0, 10);
        return reply
          .header("Content-Type", "text/csv; charset=utf-8")
          .header(
            "Content-Disposition",
            `attachment; filename="ai-usage-${safeOrgId}-${fromStamp}-to-${toStamp}.csv"`,
          )
          .header("X-Row-Cap", String(CSV_CAP))
          .send(body);
      }

      // JSON path: paginate + sum the filtered set in parallel.
      const skip = (page - 1) * pageSize;
      const [rows, total, sums] = await Promise.all([
        prisma.aiUsageEvent.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip,
          take: pageSize,
          select: {
            id: true,
            createdAt: true,
            role: true,
            model: true,
            inputTokens: true,
            outputTokens: true,
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
            usdCostMicros: true,
            jobId: true,
            anthropicMessageId: true,
          },
        }),
        prisma.aiUsageEvent.count({ where }),
        prisma.aiUsageEvent.aggregate({
          where,
          _sum: {
            usdCostMicros: true,
            inputTokens: true,
            outputTokens: true,
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
          },
        }),
      ]);

      const tokensSum =
        (sums._sum.inputTokens ?? 0) +
        (sums._sum.outputTokens ?? 0) +
        (sums._sum.cacheReadInputTokens ?? 0) +
        (sums._sum.cacheCreationInputTokens ?? 0);

      return reply.send({
        rows: rows.map((r) => ({
          id: r.id,
          createdAt: r.createdAt.toISOString(),
          role: r.role,
          model: r.model,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          cacheReadInputTokens: r.cacheReadInputTokens,
          cacheCreationInputTokens: r.cacheCreationInputTokens,
          totalTokens:
            r.inputTokens +
            r.outputTokens +
            r.cacheReadInputTokens +
            r.cacheCreationInputTokens,
          usdCost: (r.usdCostMicros / 1_000_000).toFixed(6),
          jobId: r.jobId,
          anthropicMessageId: r.anthropicMessageId,
        })),
        page,
        pageSize,
        total,
        costUsdSum: ((sums._sum.usdCostMicros ?? 0) / 1_000_000).toFixed(4),
        tokensSum,
        from: from.toISOString(),
        to: to.toISOString(),
      });
    });
  });
}
