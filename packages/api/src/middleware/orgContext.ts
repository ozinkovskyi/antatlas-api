import type { FastifyRequest, FastifyReply } from "fastify";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// Augment Fastify types for org context
declare module "fastify" {
  interface FastifyRequest {
    org: {
      id: string;
      name: string;
      clerkOrgId: string | null;
      createdByClerkUserId: string;
      createdAt: Date;
      updatedAt: Date;
    };
  }
}

export async function orgContext(request: FastifyRequest, reply: FastifyReply) {
  const org = await prisma.organization.findFirst({
    where: { createdByClerkUserId: request.userId },
  });

  if (!org) {
    return reply.code(404).send({
      error: "ORG_NOT_FOUND",
      message: "Organization not found. Complete onboarding first.",
    });
  }

  request.org = org;
}
