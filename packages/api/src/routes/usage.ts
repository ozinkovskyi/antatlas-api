// GET /api/v1/usage — per-org AI usage + member-cap status snapshot.
//
// Shadow-mode endpoint (Commit 2): enforcement is deferred to a follow-up
// PR, but this surfaces the data the dashboard (and the reconciliation
// script) needs in the meantime — for the current UTC calendar month.
//
// Response shape is intentionally flat — the dashboard usage panel
// renders directly from it without joining other endpoints.

import type { FastifyInstance } from "fastify";
import {
  getCurrentPeriodStart,
  getDefaultMonthlyTokenQuota,
} from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { prisma } from "../lib/prisma.js";

const DEFAULT_MEMBER_CAP = 5;
const DEFAULT_HARD_CAP_MULT = 2;

export async function usageRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.get("/api/v1/usage", async (request, reply) => {
      const orgId = request.org.id;
      const periodStart = getCurrentPeriodStart(new Date());

      const [counter, breakdownRows, membersActive, lastEvent] = await Promise.all([
        prisma.orgUsageCounter.findUnique({
          where: { orgId_periodStart: { orgId, periodStart } },
          select: {
            totalTokens: true,
            totalCostMicros: true,
            callCount: true,
            updatedAt: true,
          },
        }),
        prisma.aiUsageEvent.groupBy({
          by: ["role"],
          where: { orgId, createdAt: { gte: periodStart } },
          _sum: {
            inputTokens: true,
            outputTokens: true,
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
            usdCostMicros: true,
          },
          _count: { _all: true },
        }),
        prisma.organizationMember.count({
          where: { orgId, deactivatedAt: null },
        }),
        // "Last LLM call" — answers "is anything actually firing?" without
        // needing to open the history view. Scoped to the current period
        // so a 30-day-old call doesn't show on a fresh month.
        prisma.aiUsageEvent.findFirst({
          where: { orgId, createdAt: { gte: periodStart } },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        }),
      ]);

      const settings = request.org.settings;
      // monthlyTokenQuota is nullable per-row — null means "use the
      // env-configurable default" (DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS).
      const quota =
        settings?.monthlyTokenQuota ?? getDefaultMonthlyTokenQuota();
      const memberCap = settings?.memberCap ?? DEFAULT_MEMBER_CAP;
      const overageEnabled = settings?.overageEnabled ?? false;
      const hardCapMultiplier =
        settings?.overageHardCapMultiplier ?? DEFAULT_HARD_CAP_MULT;
      const pilotMode = settings?.pilotMode ?? true;

      const breakdownByRole = breakdownRows.map((r) => ({
        role: r.role,
        callCount: r._count._all,
        inputTokens: r._sum.inputTokens ?? 0,
        outputTokens: r._sum.outputTokens ?? 0,
        cacheReadInputTokens: r._sum.cacheReadInputTokens ?? 0,
        cacheCreationInputTokens: r._sum.cacheCreationInputTokens ?? 0,
        costUsd: ((r._sum.usdCostMicros ?? 0) / 1_000_000).toFixed(4),
      }));

      const used = counter?.totalTokens ?? 0;
      const costMicros = counter?.totalCostMicros ?? 0;
      const hardCap = quota * hardCapMultiplier;
      // Percentage of QUOTA used. Clamped at (hardCapMultiplier × 100)%
      // because anything above the hard cap is silently capped server-side
      // anyway; the chart shouldn't claim 350%. Computed server-side so
      // the UI stays purely presentational and we control the rounding.
      const pctUsed =
        quota > 0
          ? Math.round(
              Math.min(hardCapMultiplier * 100, (used / quota) * 100) * 100,
            ) / 100
          : 0;

      return reply.send({
        periodStart: periodStart.toISOString(),
        used,
        quota,
        hardCap,
        pctUsed,
        overageEnabled,
        pilotMode,
        callCount: counter?.callCount ?? 0,
        costUsdEstimated: (costMicros / 1_000_000).toFixed(4),
        lastCallAt: lastEvent?.createdAt?.toISOString() ?? null,
        breakdownByRole,
        memberCap,
        membersActive,
      });
    });
  });
}
