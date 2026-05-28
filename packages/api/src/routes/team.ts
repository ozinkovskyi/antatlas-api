import type { FastifyInstance } from "fastify";
import { clerkClient } from "@clerk/fastify";
import { z } from "zod";
import { NotFoundError, OrgMemberRoleSchema } from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { resolveClerkUsers } from "../services/clerkUsers.service.js";
import { recordAuditEvent } from "../lib/audit.js";

import { prisma } from "../lib/prisma.js";

// A8 — minimal team-members surface for Tier A.
// B11 (ADR-003) — added Owner-gated PATCH/DELETE for role management.
// Invitation flow is delegated to Clerk's dashboard (not AntAtlas).

const patchBodySchema = z.object({
  role: OrgMemberRoleSchema,
});

export async function teamRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/team/members — any active member (no extra gating).
    app.get("/api/v1/team/members", async (request, reply) => {
      const orgId = request.org.id;
      // v2 — pendingRejections surfaces invitations the member-cap gate
      // rejected in the last 30 days so the org admin can act (upgrade
      // tier / deactivate a member) without digging through audit logs.
      // 30-day window matches typical Clerk invite TTL; older rejections
      // are stale signal.
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const [rows, membersActive, pendingRejectionRows] = await Promise.all([
        prisma.organizationMember.findMany({
          where: { orgId },
          select: {
            id: true,
            clerkUserId: true,
            role: true,
            joinedAt: true,
            deactivatedAt: true,
          },
          orderBy: [{ deactivatedAt: "asc" }, { joinedAt: "asc" }],
        }),
        prisma.organizationMember.count({
          where: { orgId, deactivatedAt: null },
        }),
        prisma.orgAuditEvent.findMany({
          where: {
            orgId,
            action: "membership.rejected.cap",
            createdAt: { gte: thirtyDaysAgo },
          },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { id: true, createdAt: true, metadata: true },
        }),
      ]);
      const names = await resolveClerkUsers(rows.map((r) => r.clerkUserId));
      const members = rows.map((r) => ({
        ...r,
        displayName: names.get(r.clerkUserId)?.displayName ?? r.clerkUserId,
        email: names.get(r.clerkUserId)?.email ?? null,
      }));
      const memberCap = request.org.settings?.memberCap ?? 5;
      const pendingRejections = pendingRejectionRows.map((r) => ({
        id: r.id,
        rejectedAt: r.createdAt,
        clerkUserId:
          (r.metadata as { clerkUserId?: string } | null)?.clerkUserId ?? null,
      }));
      return reply.send({
        members,
        memberCap,
        membersActive,
        pendingRejections,
      });
    });

    // B11 — PATCH /api/v1/team/members/:id — Owner-only role change.
    // Promote (Viewer → Approver), demote (Approver → Viewer), or
    // re-Owner / un-Owner (use with care — `last Owner` guard prevents
    // locking everyone out).
    app.patch<{ Params: { id: string }; Body: { role: string } }>(
      "/api/v1/team/members/:id",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const body = patchBodySchema.parse(request.body);

        const member = await prisma.organizationMember.findUnique({
          where: { id: request.params.id },
          select: { id: true, orgId: true, clerkUserId: true, role: true, deactivatedAt: true },
        });
        if (!member || member.orgId !== request.org.id) {
          throw new NotFoundError("Member not found");
        }
        if (member.deactivatedAt) {
          return reply.code(409).send({
            error: "MEMBER_DEACTIVATED",
            message: "Re-activate the member before changing their role.",
          });
        }

        // Last-Owner guard: don't allow demoting the only Owner. Without
        // this, the org locks itself out of settings/team management.
        if (member.role === "Owner" && body.role !== "Owner") {
          const otherOwners = await prisma.organizationMember.count({
            where: {
              orgId: request.org.id,
              role: "Owner",
              deactivatedAt: null,
              id: { not: member.id },
            },
          });
          if (otherOwners === 0) {
            return reply.code(400).send({
              error: "LAST_OWNER",
              message: "Cannot demote the last Owner. Promote another member to Owner first.",
            });
          }
        }

        const updated = await prisma.organizationMember.update({
          where: { id: member.id },
          data: { role: body.role },
          select: {
            id: true,
            clerkUserId: true,
            role: true,
            joinedAt: true,
            deactivatedAt: true,
          },
        });

        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "member.role.changed",
          entityType: "organization_member",
          entityId: member.id,
          metadata: {
            targetClerkUserId: member.clerkUserId,
            from: member.role,
            to: body.role,
          },
        });

        return reply.send({ member: updated });
      },
    );

    // B11 — DELETE /api/v1/team/members/:id — Owner-only soft-delete.
    // Does NOT touch Clerk; for full off-boarding, Owner should also
    // remove from Clerk dashboard (which fires .deleted webhook).
    app.delete<{ Params: { id: string } }>(
      "/api/v1/team/members/:id",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const member = await prisma.organizationMember.findUnique({
          where: { id: request.params.id },
          select: { id: true, orgId: true, clerkUserId: true, role: true, deactivatedAt: true },
        });
        if (!member || member.orgId !== request.org.id) {
          throw new NotFoundError("Member not found");
        }
        if (member.deactivatedAt) {
          return reply.code(409).send({
            error: "ALREADY_DEACTIVATED",
            message: "Member is already deactivated.",
          });
        }

        // Last-Owner guard: refuse to remove the only Owner.
        if (member.role === "Owner") {
          const otherOwners = await prisma.organizationMember.count({
            where: {
              orgId: request.org.id,
              role: "Owner",
              deactivatedAt: null,
              id: { not: member.id },
            },
          });
          if (otherOwners === 0) {
            return reply.code(400).send({
              error: "LAST_OWNER",
              message: "Cannot remove the last Owner. Promote another member to Owner first.",
            });
          }
        }

        await prisma.organizationMember.update({
          where: { id: member.id },
          data: { deactivatedAt: new Date() },
        });

        // Phase 5 — force-revoke the removed user's Clerk sessions so
        // they lose access immediately, not at JWT TTL expiry (~60s).
        // Best-effort: a Clerk failure must not undo the soft-delete
        // (the row is already updated). Log and continue.
        try {
          const { data: sessions } = await clerkClient.sessions.getSessionList({
            userId: member.clerkUserId,
            status: "active",
          });
          for (const session of sessions) {
            await clerkClient.sessions.revokeSession(session.id);
          }
          fastify.log.info(
            { memberId: member.id, sessionCount: sessions.length },
            "team.member.removed — clerk sessions revoked",
          );
        } catch (err) {
          fastify.log.warn(
            { err: err instanceof Error ? err.message : String(err), memberId: member.id },
            "team.member.removed — failed to revoke clerk sessions (member still soft-deleted)",
          );
        }

        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "member.removed",
          entityType: "organization_member",
          entityId: member.id,
          metadata: {
            targetClerkUserId: member.clerkUserId,
            role: member.role,
          },
        });

        return reply.code(204).send();
      },
    );
  });
}
