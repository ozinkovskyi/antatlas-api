import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";

const prisma = new PrismaClient();

const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  clerkOrgId: z.string().optional(),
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
            role: "owner",
          },
        });
        return created;
      });

      return reply.code(201).send({ org });
    });
  });
}
