import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  approveMatch,
  rejectMatch,
  deferMatch,
  editMatch,
  NotFoundError,
} from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

const reasonSchema = z.object({ reason: z.string().optional() });
const requiredReasonSchema = z.object({ reason: z.string().min(1) });
// Spec retargeting is not exposed yet — there is no Spec model or FK to bind to,
// so accepting kind:"spec" would create unverifiable links. Add it back here when
// the spec subsystem lands (model + producer + FK).
const editSchema = z.object({
  target: z.object({
    kind: z.enum(["repo", "service"]),
    id: z.string().min(1),
  }),
  reason: z.string().min(1),
});

export async function matchesRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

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

    // POST /api/v1/matches/:id/edit
    app.post<{ Params: { id: string }; Body: z.infer<typeof editSchema> }>(
      "/api/v1/matches/:id/edit",
      async (request, reply) => {
        const body = editSchema.parse(request.body ?? {});
        await editMatch(prisma, {
          matchId: request.params.id,
          orgId: request.org.id,
          userId: request.userId,
          reason: body.reason,
          repoId: body.target.kind === "repo" ? body.target.id : null,
          specId: null,
          serviceId: body.target.kind === "service" ? body.target.id : null,
        });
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
  if (match.service) {
    return { kind: "service" as const, id: match.service.id, name: match.service.name, url: null };
  }
  if (match.specId) {
    return { kind: "spec" as const, id: match.specId, name: match.specId, url: null };
  }
  return null;
}
