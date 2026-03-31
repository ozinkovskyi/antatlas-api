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
  // GET /api/v1/github/setup-callback — NO auth, handles manifest code exchange (one-time setup)
  fastify.get("/api/v1/github/setup-callback", async (request, reply) => {
    const { code } = request.query as { code?: string };
    if (!code) return reply.code(400).send({ error: "Missing code" });

    const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });

    if (!res.ok) {
      const text = await res.text();
      fastify.log.error({ status: res.status, body: text }, "GitHub manifest exchange failed");
      return reply.code(502).send({ error: "GitHub exchange failed", details: text });
    }

    const data = await res.json() as Record<string, unknown>;
    fastify.log.info({
      app_id: data.id,
      client_id: data.client_id,
      name: data.name,
      slug: data.slug,
    }, "=== GITHUB APP CREATED ===");
    fastify.log.info({ client_secret: data.client_secret }, "client_secret");
    fastify.log.info({ webhook_secret: data.webhook_secret }, "webhook_secret");
    fastify.log.info({ pem: (data.pem as string)?.slice(0, 40) + "..." }, "private_key (truncated)");

    // Write credentials to a file for easy copy-paste
    const fs = await import("fs/promises");
    await fs.writeFile("/tmp/github_app_credentials.json", JSON.stringify(data, null, 2));
    fastify.log.info("Full credentials written to /tmp/github_app_credentials.json");

    return reply.type("text/html").send(`
      <h2>GitHub App Created!</h2>
      <p>Credentials saved to <code>/tmp/github_app_credentials.json</code></p>
      <pre>App ID: ${data.id}\nClient ID: ${data.client_id}\nName: ${data.name}</pre>
      <p>Check your terminal for full details. You can close this tab.</p>
    `);
  });

  // GET /api/v1/github/install-url — authenticated, no org required
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.get("/api/v1/github/install-url", async (request, reply) => {
      const url = generateInstallUrl(request.userId);
      return reply.send({ url });
    });

    app.get("/api/v1/github/status", async (request, reply) => {
      const org = await prisma.organization.findFirst({ where: { createdByClerkUserId: request.userId } });
      if (!org) return reply.send({ connected: false });
      const connection = await prisma.gitHubConnection.findUnique({ where: { orgId: org.id } });
      return reply.send({ connected: !!connection, accountLogin: connection?.accountLogin ?? null });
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
  // Scoped plugin so the raw-string parser doesn't affect other routes
  fastify.register(async (app) => {
    app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
      done(null, body);
    });

    app.post("/api/v1/webhooks/github", async (request, reply) => {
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
  });
}
