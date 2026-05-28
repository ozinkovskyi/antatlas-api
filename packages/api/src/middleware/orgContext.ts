import type { FastifyRequest, FastifyReply } from "fastify";

import { prisma } from "../lib/prisma.js";

export type ResolvedOrg = {
  id: string;
  name: string;
  clerkOrgId: string | null;
  createdByClerkUserId: string;
  createdAt: Date;
  updatedAt: Date;
  // v2 — surface the quota + member-cap settings on the request so
  // routes don't have to round-trip to OrganizationSettings. `null` when
  // the org has no settings row yet (lazy-created by other code paths);
  // callers should fall back to the schema defaults documented in
  // schema.prisma (monthlyTokenQuota=10_000_000, memberCap=5, etc.).
  settings: {
    memberCap: number;
    // null = use env-driven default (getDefaultMonthlyTokenQuota in
    // @antatlas/shared). Set to a number to lock a per-org override.
    monthlyTokenQuota: number | null;
    overageEnabled: boolean;
    overageHardCapMultiplier: number;
    pilotMode: boolean;
  } | null;
};

// A3 post-review — `ok` carries the matching member row so Tier B's
// `requireRole` middleware can read role + joinedAt without re-querying.
// The role is a free-text String today (Tier A writes only "owner"/"member");
// Tier B will tighten this to an enum.
export type ResolvedMembership = {
  role: string;
  joinedAt: Date;
};

export type OrgResolutionResult =
  | { status: "ok"; org: ResolvedOrg; membership: ResolvedMembership }
  | { status: "none" }
  | { status: "ambiguous"; count: number };

declare module "fastify" {
  interface FastifyRequest {
    org: ResolvedOrg;
    membership: ResolvedMembership;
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
function pickMembership(
  members: Array<{ role: string; joinedAt: Date; clerkUserId: string }>,
  userId: string,
): ResolvedMembership | null {
  // Defensive — Prisma's `where` on the included relation could match
  // multiple rows in pathological data; we still want exactly the row
  // for the requesting user.
  const m = members.find((x) => x.clerkUserId === userId) ?? members[0];
  return m ? { role: m.role, joinedAt: m.joinedAt } : null;
}

export async function resolveOrgFull(
  request: FastifyRequest,
): Promise<OrgResolutionResult> {
  if (request.clerkOrgId) {
    // Single query: org by clerkOrgId, joined to the active member row
    // matching the request's userId. The membership condition is enforced
    // by the outer `where` (`members.some`), and the `include` brings the
    // row back so we can surface role/joinedAt.
    const org = await prisma.organization.findFirst({
      where: {
        clerkOrgId: request.clerkOrgId,
        members: {
          some: { clerkUserId: request.userId, deactivatedAt: null },
        },
      },
      include: {
        members: {
          where: { clerkUserId: request.userId, deactivatedAt: null },
          select: { role: true, joinedAt: true, clerkUserId: true },
          take: 1,
        },
        settings: {
          select: {
            memberCap: true,
            monthlyTokenQuota: true,
            overageEnabled: true,
            overageHardCapMultiplier: true,
            pilotMode: true,
          },
        },
      },
    });
    if (!org) return { status: "none" };
    const { members, settings, ...orgFields } = org;
    const membership = pickMembership(members, request.userId);
    if (!membership) return { status: "none" };
    return { status: "ok", org: { ...orgFields, settings }, membership };
  }

  // No Clerk-active org header — list orgs where this user is an active
  // member. Fetch the first two so we can distinguish "exactly one" from
  // "more than one" in a single round trip. The included member row is
  // scoped to the requesting user so we can answer role/joinedAt.
  const orgs = await prisma.organization.findMany({
    where: {
      members: {
        some: { clerkUserId: request.userId, deactivatedAt: null },
      },
    },
    include: {
      members: {
        where: { clerkUserId: request.userId, deactivatedAt: null },
        select: { role: true, joinedAt: true, clerkUserId: true },
        take: 1,
      },
      settings: {
        select: {
          memberCap: true,
          monthlyTokenQuota: true,
          overageEnabled: true,
          overageHardCapMultiplier: true,
          pilotMode: true,
        },
      },
    },
    take: 2,
  });
  if (orgs.length === 0) return { status: "none" };
  // `count` is the observed page (max 2); accurate enough for the 400
  // discriminator, not for telemetry. If a future caller needs the true
  // total, run a separate count() — don't infer from this field.
  if (orgs.length > 1) return { status: "ambiguous", count: orgs.length };
  const { members, settings, ...orgFields } = orgs[0];
  const membership = pickMembership(members, request.userId);
  if (!membership) return { status: "none" };
  return { status: "ok", org: { ...orgFields, settings }, membership };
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
  request.membership = result.membership;
}
