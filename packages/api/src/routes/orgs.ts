import type { FastifyInstance } from "fastify";
import { clerkClient } from "@clerk/fastify";
import { z } from "zod";

import { prisma } from "../lib/prisma.js";
import { recordAuditEvent } from "../lib/audit.js";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";

const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  clerkOrgId: z.string().optional(),
});

// L2 — link an AntAtlas Org to a Clerk Org. Closes the manual-SQL paper-cut
// where an Owner created a Clerk Org in the dashboard but had to hand-write
// the link in our DB. The endpoint is Owner-only and validates that the
// caller is actually an admin of the target Clerk Org before persisting.
const linkClerkOrgSchema = z.object({
  clerkOrgId: z.string().min(1),
});

export async function orgsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.post("/api/v1/orgs", async (request, reply) => {
      const body = createOrgSchema.parse(request.body);

      // Check if org already exists for this user
      const existing = await prisma.organization.findFirst({
        where: { createdByClerkUserId: request.userId },
      });

      if (existing) {
        return reply.code(200).send({ org: existing });
      }

      // A3 — also seed the founding "owner" membership row in the same
      // transaction so the very next request (which goes through
      // orgContext → membership lookup) can resolve this org. Without
      // this, the user would get 404 immediately after creating their
      // org. A1's migration backfilled existing orgs; this handles
      // new-org creation going forward.
      const org = await prisma.$transaction(async (tx) => {
        const created = await tx.organization.create({
          data: {
            name: body.name,
            clerkOrgId: body.clerkOrgId,
            createdByClerkUserId: request.userId,
          },
        });
        await tx.organizationMember.create({
          data: {
            orgId: created.id,
            clerkUserId: request.userId,
            // B9 / ADR-002 — first creator is always Owner.
            role: "Owner",
          },
        });
        return created;
      });

      // B7 — audit org creation. Includes the org id so other audit reads
      // can join across the lifecycle (created → connected → first proposal).
      await recordAuditEvent({
        prisma,
        orgId: org.id,
        userId: request.userId,
        action: "org.created",
        entityType: "organization",
        entityId: org.id,
        metadata: { name: org.name, clerkOrgId: org.clerkOrgId },
      });

      // ATL-049 — explicit action log alongside the audit row. Lighter
      // weight than the audit (no DB write), routed through pino redact.
      request.log.info(
        { action: "org.create", orgId: org.id, userId: request.userId },
        "Org created",
      );

      return reply.code(201).send({ org });
    });

    // L2 — PUT /api/v1/orgs/link-clerk
    // Owner-only. Links the current AntAtlas Org to a Clerk Org so the
    // organizationMembership.* webhook chain has somewhere to land.
    // Validates that:
    //   1. AntAtlas Org isn't already linked to a *different* Clerk Org.
    //   2. The Clerk Org exists.
    //   3. The requesting user is an admin in that Clerk Org.
    //   4. No other AntAtlas Org is already using this Clerk Org id.
    // Idempotent on the happy path: linking to the same id returns 200 with
    // the unchanged row.
    app.put(
      "/api/v1/orgs/link-clerk",
      { preHandler: [orgContext, requireRole("Owner")] },
      async (request, reply) => {
        const body = linkClerkOrgSchema.parse(request.body);

        // Idempotent re-link to the same id.
        if (request.org.clerkOrgId === body.clerkOrgId) {
          return reply.code(200).send({ org: request.org });
        }
        // Refuse to silently overwrite an existing link.
        if (request.org.clerkOrgId && request.org.clerkOrgId !== body.clerkOrgId) {
          return reply.code(409).send({
            error: "ALREADY_LINKED",
            message:
              "Organization is already linked to a different Clerk Org. " +
              "Unlinking via UI is not supported yet — contact support if you " +
              "need to re-link.",
          });
        }

        // Validate Clerk Org exists + user is admin of it.
        let userClerkRole: string | null = null;
        try {
          const memberships = await clerkClient.organizations.getOrganizationMembershipList({
            organizationId: body.clerkOrgId,
            limit: 100,
          });
          const me = memberships.data.find(
            (m) => m.publicUserData?.userId === request.userId,
          );
          if (!me) {
            return reply.code(403).send({
              error: "NOT_MEMBER_OF_CLERK_ORG",
              message:
                "You are not a member of this Clerk organization. Join it in the Clerk dashboard first.",
            });
          }
          userClerkRole = me.role ?? null;
        } catch {
          // Clerk SDK 4xx (org doesn't exist OR you're not authorized to read it).
          return reply.code(404).send({
            error: "CLERK_ORG_NOT_FOUND",
            message:
              "Clerk organization not found, or you don't have access to it.",
          });
        }

        // The Clerk role enum varies across SDK versions: `admin` (older)
        // vs `org:admin` (system-role v2). Accept both.
        if (userClerkRole !== "admin" && userClerkRole !== "org:admin") {
          return reply.code(403).send({
            error: "NOT_ADMIN_OF_CLERK_ORG",
            message:
              "You must be an admin of the Clerk organization to link it. " +
              "Ask the current admin to promote you, then retry.",
          });
        }

        // Cross-org uniqueness: another AntAtlas Org could already own this clerkOrgId.
        const conflict = await prisma.organization.findUnique({
          where: { clerkOrgId: body.clerkOrgId },
        });
        if (conflict && conflict.id !== request.org.id) {
          return reply.code(409).send({
            error: "CLERK_ORG_ALREADY_USED",
            message:
              "This Clerk organization is already linked to a different AntAtlas org.",
          });
        }

        const updated = await prisma.organization.update({
          where: { id: request.org.id },
          data: { clerkOrgId: body.clerkOrgId },
        });

        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId,
          action: "org.clerk_linked",
          entityType: "organization",
          entityId: request.org.id,
          metadata: { clerkOrgId: body.clerkOrgId },
        });

        return reply.code(200).send({ org: updated });
      },
    );
  });
}
