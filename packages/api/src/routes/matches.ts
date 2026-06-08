import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  approveMatch,
  rejectMatch,
  deferMatch,
  editMatch,
  reviveMatch,
  unconfirmMatch,
  NotFoundError,
  JOBS,
  enqueue,
  deriveJobId,
} from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { freshnessQueue } from "../services/queue.service.js";

import { prisma } from "../lib/prisma.js";

const reasonSchema = z.object({ reason: z.string().optional() });
const requiredReasonSchema = z.object({ reason: z.string().min(1) });
const editSchema = z.object({
  target: z.object({
    kind: z.enum(["repo", "spec", "service"]),
    id: z.string().min(1),
  }),
  reason: z.string().min(1),
});

// Three virtual statuses sit alongside the real enum values:
//   - "open"    aggregates needs_review + auto_linked + unmapped (action-required)
//   - "trusted" is confirmed only (read-only audit; human-locked)
//   - "archive" aggregates rejected + deferred (terminal but restorable)
// auto_linked moved into "open" because the engine's high-confidence guess
// still needs a human to confirm/reject before it counts as truly trusted.
// All are UI conveniences — the underlying MatchStatus enum is unchanged, and
// the legacy single-status values still work for deep links and bookmarks.
const listQuerySchema = z.object({
  status: z
    .enum([
      "auto_linked",
      "confirmed",
      "needs_review",
      "rejected",
      "deferred",
      "unmapped",
      "open",
      "trusted",
      "archive",
    ])
    .optional(),
  // Free-text search pushed down to the DB so it works across paginated
  // results. Matches doc title, repo name/fullName, spec title, service name.
  // Trim + cap length so a runaway URL can't blow out a Postgres ILIKE.
  // Whitespace-only is treated as no filter (handled in the route via truthiness).
  q: z.string().trim().max(200).optional(),
  // P3 — Coverage-gaps deeplink. When set, narrows the queue to matches
  // whose ConfluencePage lives in this space. The Coverage gaps page's
  // "triage backlog" rows use this so a click lands on exactly the
  // unmapped pages of one space — no scroll, no scan-by-title.
  spaceId: z.string().uuid().optional(),
  // Repo diagnostics deeplink. Narrows the queue to matches whose target
  // repository is this one — the "approve them here" CTA on the repo
  // diagnostics page lands the reviewer on exactly the matches blocking
  // that repo from producing proposals.
  repoId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

export async function matchesRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/matches/queue/summary — canonical bucket totals.
    // Single source of truth so the Freshness page's "Needs review" badge and
    // the Review Queue tab counts cannot drift apart. See queueBuckets.ts and
    // queueReconciliation.test.ts.
    app.get("/api/v1/matches/queue/summary", async (request, reply) => {
      const grouped = await prisma.docCodeMatch.groupBy({
        by: ["status"],
        where: { orgId: request.org.id },
        _count: { _all: true },
      });
      const byStatus = Object.fromEntries(grouped.map((g) => [g.status, g._count._all])) as Record<string, number>;

      const needs_review = byStatus["needs_review"] ?? 0;
      const unmapped = byStatus["unmapped"] ?? 0;
      const rejected = byStatus["rejected"] ?? 0;
      const deferred = byStatus["deferred"] ?? 0;
      const auto_linked = byStatus["auto_linked"] ?? 0;
      const confirmed = byStatus["confirmed"] ?? 0;

      return reply.send({
        // Raw per-status counts. Used by sub-chips and the FE optimistic
        // patcher when it predicts a row transition.
        buckets: {
          needs_review,
          auto_linked,
          unmapped,
          confirmed,
          rejected,
          deferred,
        },
        // Pre-aggregated virtual-tab totals. The FE reads these directly so
        // every tab counter has the same shape (no per-tab indirection, no
        // FE math). `open` is also the value the Freshness "needs review"
        // badge should equal — auto_linked joined the gate because reviewers
        // are expected to confirm the engine's guess before it counts as
        // trusted.
        tabs: {
          open: needs_review + auto_linked + unmapped,
          trusted: confirmed,
          archive: rejected + deferred,
        },
      });
    });

    // GET /api/v1/matches — review queue listing.
    // Default status=needs_review so the page can be opened with no params.
    // Returns enough per-row context (target, top signal, score) to render the
    // queue without N+1 calls to /evidence.
    app.get<{ Querystring: { status?: string; q?: string; page?: string; pageSize?: string } }>(
      "/api/v1/matches",
      async (request, reply) => {
        const query = listQuerySchema.parse(request.query ?? {});
        const status = query.status ?? "open";
        const skip = (query.page - 1) * query.pageSize;

        const statusWhere: Prisma.DocCodeMatchWhereInput =
          status === "open"
            ? { orgId: request.org.id, status: { in: ["needs_review", "auto_linked", "unmapped"] } }
            : status === "trusted"
              ? { orgId: request.org.id, status: "confirmed" }
              : status === "archive"
                ? { orgId: request.org.id, status: { in: ["rejected", "deferred"] } }
                : { orgId: request.org.id, status };

        // spaceId narrows to matches whose ConfluencePage lives in the
        // given space — driven by the Coverage gaps "Review N matches"
        // deeplink. The DocCodeMatch → DocSource → ConfluencePage →
        // ConfluenceSpace chain is JOIN-able through Prisma's nested
        // `is` clause. Composes cleanly with status + q filters.
        const spaceWhere: Prisma.DocCodeMatchWhereInput = query.spaceId
          ? {
              docSource: {
                is: {
                  confluencePage: { is: { spaceId: query.spaceId } },
                },
              },
            }
          : {};

        const repoWhere: Prisma.DocCodeMatchWhereInput = query.repoId
          ? { repoId: query.repoId }
          : {};

        // q is OR-ed across the same columns we render in the table so reviewers
        // can search by what they see (doc title, target name). Case-insensitive
        // ILIKE in Postgres.
        const where: Prisma.DocCodeMatchWhereInput = query.q
          ? {
              ...statusWhere,
              ...spaceWhere,
              ...repoWhere,
              OR: [
                { docSource: { title: { contains: query.q, mode: "insensitive" } } },
                { repo: { name: { contains: query.q, mode: "insensitive" } } },
                { repo: { fullName: { contains: query.q, mode: "insensitive" } } },
                { spec: { title: { contains: query.q, mode: "insensitive" } } },
                { service: { name: { contains: query.q, mode: "insensitive" } } },
              ],
            }
          : { ...statusWhere, ...spaceWhere, ...repoWhere };
        const [total, matches] = await Promise.all([
          prisma.docCodeMatch.count({ where }),
          prisma.docCodeMatch.findMany({
            where,
            orderBy: { decidedAt: "desc" },
            skip,
            take: query.pageSize,
            include: {
              docSource: {
                select: { id: true, title: true, url: true, provider: true },
              },
              repo: { select: { id: true, name: true, fullName: true } },
              spec: { select: { id: true, title: true, source: true, externalId: true } },
              service: { select: { id: true, name: true } },
              signals: {
                orderBy: { weight: "desc" },
                take: 1,
                select: { type: true },
              },
              // Most recent decision log row — Archive rows use this to preview
              // the reject/defer reason inline so reviewers don't have to open
              // the drawer just to see "duplicate of X". Null on rows that have
              // never been touched (e.g. a freshly inserted needs_review).
              decisionLogs: {
                orderBy: { decidedAt: "desc" },
                take: 1,
                select: { reason: true },
              },
              _count: { select: { signals: true } },
            },
          }),
        ]);

        return reply.send({
          items: matches.map((m) => ({
            matchId: m.id,
            status: m.status,
            score: m.score,
            decidedAt: m.decidedAt.toISOString(),
            updatedAt: m.updatedAt.toISOString(),
            docSource: {
              id: m.docSource.id,
              title: m.docSource.title,
              url: m.docSource.url,
              provider: m.docSource.provider,
            },
            target: resolveTarget(m),
            signalCount: m._count.signals,
            topSignalType: m.signals[0]?.type ?? null,
            lastDecisionReason: m.decisionLogs[0]?.reason ?? null,
          })),
          total,
          page: query.page,
          pageSize: query.pageSize,
          hasMore: skip + matches.length < total,
        });
      },
    );

    // GET /api/v1/matches/:id/evidence — fetch all evidence for the panel
    app.get<{ Params: { id: string } }>(
      "/api/v1/matches/:id/evidence",
      async (request, reply) => {
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/approve
    app.post<{ Params: { id: string }; Body: { reason?: string } }>(
      "/api/v1/matches/:id/approve",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = reasonSchema.parse(request.body ?? {});
        await approveMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
        });
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/reject
    app.post<{ Params: { id: string }; Body: { reason: string } }>(
      "/api/v1/matches/:id/reject",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = requiredReasonSchema.parse(request.body ?? {});
        await rejectMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
        });
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/defer
    app.post<{ Params: { id: string }; Body: { reason?: string } }>(
      "/api/v1/matches/:id/defer",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = reasonSchema.parse(request.body ?? {});
        await deferMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
        });
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/revive — flip deferred|rejected → needs_review.
    // Powers the Defer toast Undo *and* the Archive tab Restore button.
    // Status-gated to deferred or rejected; reviving anything else is a
    // ConflictError. See RESTORABLE_STATUSES in matchReview.ts.
    app.post<{ Params: { id: string }; Body: { reason?: string } }>(
      "/api/v1/matches/:id/revive",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = reasonSchema.parse(request.body ?? {});
        await reviveMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
        });
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/unconfirm — flip confirmed → needs_review.
    // Drawer-only "Re-open for review" affordance — there's no row button.
    // Status-gated to confirmed; unconfirming anything else is a ConflictError.
    // Audit log records the transition with previousStatus=confirmed so an
    // unconfirm is distinguishable from an archive restore (revive) that also
    // ends at needs_review.
    app.post<{ Params: { id: string }; Body: { reason?: string } }>(
      "/api/v1/matches/:id/unconfirm",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = reasonSchema.parse(request.body ?? {});
        await unconfirmMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
        });
        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );

    // POST /api/v1/matches/:id/edit
    app.post<{ Params: { id: string }; Body: z.infer<typeof editSchema> }>(
      "/api/v1/matches/:id/edit",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = editSchema.parse(request.body ?? {});
        const updated = await editMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
          repoId: body.target.kind === "repo" ? body.target.id : null,
          specId: body.target.kind === "spec" ? body.target.id : null,
          serviceId: body.target.kind === "service" ? body.target.id : null,
        });

        // B4.5: an edit either retargets the match (different repo/spec/service →
        // freshness inputs change) or flips status to confirmed (trust gate now
        // admits this page). Either way the previously computed freshness is
        // stale. Dispatch a single-page recompute so the dashboard reflects the
        // new state immediately rather than waiting for the next org-wide run.
        const page = await prisma.confluencePage.findFirst({
          where: { docSourceId: updated.docSourceId },
          select: { id: true },
        });
        if (page) {
          await enqueue(
            freshnessQueue,
            JOBS.COMPUTE_FRESHNESS,
            { orgId: request.org.id, pageIds: [page.id] },
            {
              request,
              opts: {
                jobId: deriveJobId({
                  jobName: JOBS.COMPUTE_FRESHNESS,
                  orgId: request.org.id,
                  pageId: page.id,
                }),
              },
            },
          );
        }

        const evidence = await loadEvidence(request.org.id, request.params.id);
        return reply.send(evidence);
      },
    );
  });
}

async function loadEvidence(orgId: string, matchId: string) {
  const match = await prisma.docCodeMatch.findUnique({
    where: { id: matchId },
    include: {
      signals: { orderBy: { createdAt: "asc" } },
      repo: { select: { id: true, name: true, fullName: true } },
      spec: { select: { id: true, title: true, source: true, externalId: true } },
      service: { select: { id: true, name: true } },
      freshnessStates: { orderBy: { computedAt: "desc" }, take: 1 },
    },
  });
  if (!match || match.orgId !== orgId) {
    throw new NotFoundError("Match not found");
  }

  const target = resolveTarget(match);
  const freshness =
    match.freshnessStates[0] && (match.status === "auto_linked" || match.status === "confirmed")
      ? { state: match.freshnessStates[0].state, reason: match.freshnessStates[0].reason ?? null }
      : null;

  return {
    matchId: match.id,
    docSourceId: match.docSourceId,
    status: match.status,
    target,
    signals: match.signals.map((s) => ({
      type: s.type,
      source: s.source,
      value: s.value,
      weight: s.weight,
      evidenceText: s.evidenceText ?? null,
      evidenceLocation: s.evidenceLocation ?? null,
    })),
    freshness,
  };
}

function resolveTarget(match: {
  repoId: string | null;
  specId: string | null;
  serviceId: string | null;
  repo: { id: string; name: string; fullName: string } | null;
  spec: { id: string; title: string | null; source: string; externalId: string } | null;
  service: { id: string; name: string } | null;
}) {
  if (match.repo) {
    return {
      kind: "repo" as const,
      id: match.repo.id,
      name: match.repo.fullName,
      url: `https://github.com/${match.repo.fullName}`,
    };
  }
  if (match.spec) {
    return {
      kind: "spec" as const,
      id: match.spec.id,
      name: match.spec.title ?? match.spec.externalId,
      url: null,
    };
  }
  if (match.service) {
    return { kind: "service" as const, id: match.service.id, name: match.service.name, url: null };
  }
  return null;
}
