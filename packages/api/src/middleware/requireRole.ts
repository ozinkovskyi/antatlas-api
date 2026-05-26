import type { FastifyRequest, FastifyReply } from "fastify";
import { type OrgMemberRole, roleSatisfies } from "@antatlas/shared";

// B10 / ADR-002 — role gating middleware.
//
// Usage:
//   app.addHook("onRequest", app.authenticate);
//   app.addHook("onRequest", orgContext);
//   app.addHook("preHandler", requireRole("Approver"));
//
// `requireRole("Approver")` blocks Viewer; `requireRole("Owner")` blocks
// Viewer and Approver. Hierarchy semantics live in `roleSatisfies` —
// Owner satisfies any requirement, Viewer satisfies only Viewer.
//
// Why `preHandler` and not `onRequest`: orgContext runs in onRequest and
// populates `request.membership`. requireRole reads that, so it must run
// AFTER orgContext — preHandler runs after every onRequest hook completes.

export function requireRole(required: OrgMemberRole) {
  return async function requireRoleHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const membership = request.membership;
    if (!membership) {
      // Defensive: should never fire if orgContext ran first. If it
      // does, treat as "no membership" — equivalent to 404 ORG_NOT_FOUND.
      return reply.code(404).send({
        error: "ORG_NOT_FOUND",
        message: "Organization not resolved.",
      });
    }
    if (!roleSatisfies(membership.role as OrgMemberRole, required)) {
      // 403, not 404 — caller IS authenticated and IS in the org, but
      // lacks the role. Distinct from cross-org access (404 to avoid
      // existence disclosure). Audit-logged so Owners can spot probing.
      return reply.code(403).send({
        error: "INSUFFICIENT_ROLE",
        message: `This action requires the ${required} role.`,
        required,
        actual: membership.role,
      });
    }
  };
}
