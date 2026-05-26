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

export type OrgResolutionResult =
  | { status: "ok"; org: ResolvedOrg }
  | { status: "none" }
  | { status: "ambiguous"; count: number };

declare module "fastify" {
  interface FastifyRequest {
    org: ResolvedOrg;
  }
}

/**
 * A3 — canonical org resolver, backed by `OrganizationMember` (A1).
 *
 * Resolution order:
 *   1. If `request.clerkOrgId` is set (user selected an org via Clerk's
 *      Org Switcher), find the Organization by its unique `clerkOrgId`
 *      AND require an ACTIVE membership row for `request.userId` (via
 *      a single relation-filter query). A deactivated or missing
 *      membership is a clean miss — no fallback to creator-based lookup,
 *      or we'd leak data from the wrong tenant.
 *   2. Otherwise, find all orgs where this user has an active membership:
 *        - exactly one  → ok
 *        - zero         → none (404 in `orgContext`)
 *        - more than 1  → ambiguous (400, ask client to send the header)
 *
 * The `Organization.createdByClerkUserId` legacy fallback has been removed.
 * That column stays in the schema and is still written by `orgs.ts` on org
 * creation, but no read path uses it.
 */
export async function resolveOrgFull(
  request: FastifyRequest,
): Promise<OrgResolutionResult> {
  if (request.clerkOrgId) {
    // Single query: org by clerkOrgId AND active membership exists.
    const org = await prisma.organization.findFirst({
      where: {
        clerkOrgId: request.clerkOrgId,
        members: {
          some: { clerkUserId: request.userId, deactivatedAt: null },
        },
      },
    });
    return org ? { status: "ok", org } : { status: "none" };
  }

  // No Clerk-active org header — list orgs where this user is an active
  // member. Fetch the first two so we can distinguish "exactly one" from
  // "more than one" in a single round trip.
  const orgs = await prisma.organization.findMany({
    where: {
      members: {
        some: { clerkUserId: request.userId, deactivatedAt: null },
      },
    },
    take: 2,
  });
  if (orgs.length === 0) return { status: "none" };
  if (orgs.length > 1) return { status: "ambiguous", count: orgs.length };
  return { status: "ok", org: orgs[0] };
}

/**
 * Soft-miss wrapper used by `/github/status` and `/confluence/status` —
 * those endpoints render "not connected" identically for `none` and
 * `ambiguous`, so they don't need the discriminator.
 */
export async function resolveOrg(
  request: FastifyRequest,
): Promise<ResolvedOrg | null> {
  const result = await resolveOrgFull(request);
  return result.status === "ok" ? result.org : null;
}

export async function orgContext(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const result = await resolveOrgFull(request);

  if (result.status === "ambiguous") {
    return reply.code(400).send({
      error: "MULTIPLE_ORGS_NO_HEADER",
      message:
        "Multiple organizations available. Use the Clerk Org Switcher in the dashboard to pick one before retrying.",
    });
  }

  if (result.status === "none") {
    return reply.code(404).send({
      error: "ORG_NOT_FOUND",
      message: "Organization not found. Complete onboarding first.",
    });
  }

  request.org = result.org;
}
