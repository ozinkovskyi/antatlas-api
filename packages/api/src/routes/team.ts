import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { orgContext } from "../middleware/orgContext.js";

const prisma = new PrismaClient();

// A8 — minimal team-members surface for Tier A. Lists every membership
// row (active + deactivated) for the resolved org. No role gating yet —
// any active member can read this; Tier B will wire `requireRole` so
// only Owner/Approver can see deactivated rows.
//
// Returned shape is intentionally flat — no Clerk display-name resolution
// here (that's a Tier B / follow-up enrichment). The UI renders the raw
// `clerkUserId` so even at 5 users in a pilot, the founder can correlate
// rows with their Clerk dashboard.
export async function teamRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.get("/api/v1/team/members", async (request, reply) => {
      const members = await prisma.organizationMember.findMany({
        where: { orgId: request.org.id },
        select: {
          id: true,
          clerkUserId: true,
          role: true,
          joinedAt: true,
          deactivatedAt: true,
        },
        // Deterministic order: oldest first, deactivated rows sink to the
        // bottom via Postgres's NULLS LAST default on ASC ordering of
        // joinedAt + a secondary sort on deactivatedAt.
        orderBy: [{ deactivatedAt: "asc" }, { joinedAt: "asc" }],
      });
      return reply.send({ members });
    });
  });
}
