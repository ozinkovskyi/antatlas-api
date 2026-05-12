import type { FastifyRequest, FastifyReply } from "fastify";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export type ResolvedOrg = {
  id: string;
  name: string;
  clerkOrgId: string | null;
  createdByClerkUserId: string;
  createdAt: Date;
  updatedAt: Date;
};

// Augment Fastify types for org context
declare module "fastify" {
  interface FastifyRequest {
    org: ResolvedOrg;
  }
}

/**
 * Sprint item 4 — canonical org resolver used by both `orgContext` (the
 * 404-on-miss middleware) and inline route handlers that want a soft miss
 * (e.g. `/confluence/status` returns `{ connected: false }` if no org).
 *
 * Resolution order:
 *   1. If the request carries a Clerk-active orgId (the user has switched
 *      organisations via Clerk's Org Switcher), look up the local org by its
 *      unique `clerkOrgId`. This is the correct multi-org behaviour.
 *   2. Otherwise (personal Clerk context, or single-org account), fall back
 *      to "first org created by this user" — preserves behaviour for the
 *      no-Clerk-org single-tenant case.
 *
 * Returns null when nothing matches; callers decide whether to 404 or return
 * a soft payload.
 */
export async function resolveOrg(request: FastifyRequest): Promise<ResolvedOrg | null> {
  if (request.clerkOrgId) {
    const byClerkOrg = await prisma.organization.findUnique({
      where: { clerkOrgId: request.clerkOrgId },
    });
    if (byClerkOrg) return byClerkOrg;
    // Active Clerk org exists but isn't mapped locally — do NOT silently
    // fall through to "first org" or we'd leak data from the wrong tenant.
    return null;
  }
  return prisma.organization.findFirst({
    where: { createdByClerkUserId: request.userId },
  });
}

export async function orgContext(request: FastifyRequest, reply: FastifyReply) {
  const org = await resolveOrg(request);

  if (!org) {
    return reply.code(404).send({
      error: "ORG_NOT_FOUND",
      message: "Organization not found. Complete onboarding first.",
    });
  }

  request.org = org;
}
