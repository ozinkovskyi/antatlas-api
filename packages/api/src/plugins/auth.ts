import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { getAuth } from "@clerk/fastify";
import fp from "fastify-plugin";

// Augment Fastify types
declare module "fastify" {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    userId: string;
    // Sprint item 4 — capture the Clerk-active organisation id from the JWT
    // so org resolution can target the org the user is *currently* viewing,
    // not "first org owned by this user". NULL when the user is operating
    // outside any organisation (personal context).
    clerkOrgId: string | null;
  }
}

// S1 fix — pure helper for the pending-session check. Exported for
// direct unit testing without booting Fastify + Clerk.
//
// ADR-001 — AntAtlas does not depend on Clerk Organizations, so a
// session in `pending` status (Clerk's `sts` claim) cannot be completed
// from inside our app. Letting such a JWT through would mean a half-
// authenticated session reaches every route. Reject at the authenticate
// boundary with a recognizable error code so the client can route the
// user back to login.
export function isSessionPending(
  sessionClaims: { sts?: string } | null | undefined,
): boolean {
  return sessionClaims?.sts === "pending";
}

// Decorates the root instance with `authenticate`.
// clerkPlugin must be registered on the root instance BEFORE this plugin.
export const authPlugin = fp(async function authPlugin(fastify: FastifyInstance) {
  fastify.decorate(
    "authenticate",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = getAuth(request);
      if (!auth.userId) {
        return reply.code(401).send({ error: "UNAUTHORIZED", message: "Unauthorized" });
      }
      if (isSessionPending(auth.sessionClaims as { sts?: string } | undefined)) {
        return reply.code(401).send({
          error: "SESSION_PENDING",
          message:
            "Session has uncompleted Clerk tasks. Sign out and ask an admin to disable the blocking session task in Clerk dashboard.",
        });
      }
      request.userId = auth.userId;
      request.clerkOrgId = auth.orgId ?? null;
    },
  );
});
