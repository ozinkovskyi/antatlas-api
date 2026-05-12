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
      request.userId = auth.userId;
      request.clerkOrgId = auth.orgId ?? null;
    },
  );
});
