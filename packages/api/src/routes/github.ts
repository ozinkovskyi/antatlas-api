import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { JOBS } from "@antatlas/shared";
import { generateInstallUrl, verifyWebhookSignature } from "../services/github.service.js";
import { githubQueue, webhookQueue } from "../services/queue.service.js";
import { orgContext } from "../middleware/orgContext.js";
import type {
  GitHubInstallationPayload,
  GitHubPullRequestPayload,
} from "@antatlas/shared";

const prisma = new PrismaClient();

const callbackSchema = z.object({
  installationId: z.number(),
  accountLogin: z.string().optional().default(""),
  accountType: z.string().default("Organization"),
  permissions: z.record(z.string()).default({}),
});

export async function githubRoutes(fastify: FastifyInstance) {
  // GET /api/v1/github/install-url — authenticated, no org required
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.get("/api/v1/github/install-url", async (request, reply) => {
      const url = generateInstallUrl(request.userId);
      return reply.send({ url });
    });
  });

  // POST /api/v1/github/callback — authenticated, with org context
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.post("/api/v1/github/callback", async (request, reply) => {
      const body = callbackSchema.parse(request.body);

      await prisma.gitHubConnection.upsert({
        where: { orgId: request.org.id },
        create: {
          orgId: request.org.id,
          installationId: BigInt(body.installationId),
          accountLogin: body.accountLogin,
          accountType: body.accountType,
          permissions: body.permissions,
        },
        update: {
          installationId: BigInt(body.installationId),
          accountLogin: body.accountLogin,
          accountType: body.accountType,
          permissions: body.permissions,
        },
      });

      await githubQueue.add(JOBS.INGEST_REPOS, {
        orgId: request.org.id,
        installationId: body.installationId,
      });

      return reply.code(202).send({ status: "ingestion_started" });
    });
  });

  // POST /api/v1/webhooks/github — NO auth, uses HMAC verification
  fastify.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    done(null, body);
  });

  fastify.post("/api/v1/webhooks/github", async (request, reply) => {
    const rawBody = request.body as string;
    const signature = request.headers["x-hub-signature-256"] as string;

    if (!signature || !verifyWebhookSignature(rawBody, signature)) {
      return reply.code(401).send({ error: "Invalid webhook signature" });
    }

    const eventType = request.headers["x-github-event"] as string;
    const payload = JSON.parse(rawBody);

    if (eventType === "installation") {
      const installPayload = payload as GitHubInstallationPayload;
      fastify.log.info(
        { action: installPayload.action, installationId: installPayload.installation.id },
        "GitHub installation event",
      );
      // Handled via manual callback flow
      return reply.code(200).send({ received: true });
    }

    if (eventType === "pull_request") {
      const prPayload = payload as GitHubPullRequestPayload;
      if (prPayload.action === "closed" && prPayload.pull_request.merged) {
        // Find org by GitHub repo ID
        const repo = await prisma.repository.findFirst({
          where: { githubRepoId: BigInt(prPayload.repository.id) },
        });

        if (repo) {
          await webhookQueue.add(JOBS.PROCESS_PR_WEBHOOK, {
            orgId: repo.orgId,
            repoId: repo.id,
            prNumber: prPayload.number,
            prTitle: prPayload.pull_request.title,
            prAuthor: prPayload.pull_request.user.login,
            mergedAt: prPayload.pull_request.merged_at!,
            changedFiles: [], // worker fetches the actual files
          });
          fastify.log.info(
            { prNumber: prPayload.number, repoFullName: prPayload.repository.full_name },
            "PR merge queued for processing",
          );
        }
      }
      return reply.code(200).send({ received: true });
    }

    return reply.code(200).send({ received: true });
  });
}
