import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { JOBS, SYNC_STATUS, SYNC_STALE_MINUTES } from "@antatlas/shared";
import { generateInstallUrl, verifyWebhookSignature, getInstallationToken, getInstallation, listInstallationRepos } from "../services/github.service.js";
import { githubQueue, webhookQueue } from "../services/queue.service.js";
import { orgContext } from "../middleware/orgContext.js";
import type {
  GitHubInstallationPayload,
  GitHubInstallationRepositoriesPayload,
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

    // GET /api/v1/github/manage-url — URL to manage repo access on GitHub (opens in new tab)
    app.get("/api/v1/github/manage-url", async (request, reply) => {
      const org = await prisma.organization.findFirst({ where: { createdByClerkUserId: request.userId } });
      if (!org) return reply.code(404).send({ error: "Org not found" });
      const connection = await prisma.gitHubConnection.findUnique({ where: { orgId: org.id } });
      if (!connection) return reply.code(404).send({ error: "GitHub not connected" });
      const url = `https://github.com/settings/installations/${connection.installationId}`;
      return reply.send({ url });
    });

    // POST /api/v1/github/sync-repos — reconcile DB repos with current GitHub installation access
    app.post("/api/v1/github/sync-repos", async (request, reply) => {
      const org = await prisma.organization.findFirst({ where: { createdByClerkUserId: request.userId } });
      if (!org) return reply.code(404).send({ error: "Org not found" });
      const connection = await prisma.gitHubConnection.findUnique({ where: { orgId: org.id } });
      if (!connection) return reply.code(400).send({ error: "GitHub not connected" });

      // Duplicate guard — reject if an org-wide sync is already active
      const existing = await prisma.syncJob.findFirst({
        where: { orgId: org.id, scope: "org", status: SYNC_STATUS.ACTIVE },
      });
      if (existing) return reply.code(409).send({ error: "Sync already in progress" });

      const token = await getInstallationToken(connection.installationId);
      const ghRepos = await listInstallationRepos(token);
      const activeIds = ghRepos.map((r) => BigInt(r.id));

      // Remove repos no longer accessible
      await prisma.repository.deleteMany({
        where: { orgId: org.id, githubRepoId: { notIn: activeIds } },
      });

      // Create sync job row and queue ingestion
      let syncJobId: string | null = null;
      if (ghRepos.length > 0) {
        const syncJob = await prisma.syncJob.create({
          data: { orgId: org.id, scope: "org" },
        });
        syncJobId = syncJob.id;
        await githubQueue.add(JOBS.INGEST_REPOS, {
          orgId: org.id,
          installationId: Number(connection.installationId),
          syncJobId: syncJob.id,
        });
      }

      const repos = await prisma.repository.findMany({
        where: { orgId: org.id },
        orderBy: { updatedAt: "desc" },
        select: { id: true, name: true, fullName: true, language: true, fileCount: true, lastSyncedAt: true },
      });

      return reply.send({ repos, queued: ghRepos.length > 0, syncJobId });
    });

    // GET /api/v1/github/sync-status — active/recent sync jobs for the org
    app.get("/api/v1/github/sync-status", async (request, reply) => {
      const org = await prisma.organization.findFirst({ where: { createdByClerkUserId: request.userId } });
      if (!org) return reply.code(404).send({ error: "Org not found" });

      // Mark stale active jobs (>10 min) as failed
      const staleThreshold = new Date(Date.now() - SYNC_STALE_MINUTES * 60_000);
      await prisma.syncJob.updateMany({
        where: { orgId: org.id, status: SYNC_STATUS.ACTIVE, startedAt: { lt: staleThreshold } },
        data: { status: SYNC_STATUS.FAILED, error: "Timed out", completedAt: new Date() },
      });

      const jobs = await prisma.syncJob.findMany({
        where: { orgId: org.id, startedAt: { gt: new Date(Date.now() - 24 * 60 * 60_000) } },
        orderBy: { startedAt: "desc" },
        take: 10,
        select: {
          id: true, scope: true, repoId: true, status: true,
          progress: true, error: true, startedAt: true, completedAt: true,
        },
      });

      return reply.send({ jobs });
    });
  });

  // POST /api/v1/github/callback — authenticated, with org context
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    app.post("/api/v1/github/callback", async (request, reply) => {
      const body = callbackSchema.parse(request.body);

      // Fetch real account info from GitHub API
      let accountLogin = body.accountLogin;
      let accountType = body.accountType;
      try {
        const installation = await getInstallation(body.installationId);
        accountLogin = installation.accountLogin;
        accountType = installation.accountType;
      } catch (err) {
        fastify.log.warn({ err }, "Could not fetch installation details from GitHub, using fallback values");
      }

      await prisma.gitHubConnection.upsert({
        where: { orgId: request.org.id },
        create: {
          orgId: request.org.id,
          installationId: BigInt(body.installationId),
          accountLogin,
          accountType,
          permissions: body.permissions,
        },
        update: {
          installationId: BigInt(body.installationId),
          accountLogin,
          accountType,
          permissions: body.permissions,
        },
      });

      const syncJob = await prisma.syncJob.create({
        data: { orgId: request.org.id, scope: "org" },
      });

      await githubQueue.add(JOBS.INGEST_REPOS, {
        orgId: request.org.id,
        installationId: body.installationId,
        syncJobId: syncJob.id,
      });

      return reply.code(202).send({ status: "ingestion_started", syncJobId: syncJob.id });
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

    if (eventType === "installation_repositories") {
      const repoPayload = payload as GitHubInstallationRepositoriesPayload;

      // Find org by installation ID
      const connection = await prisma.gitHubConnection.findFirst({
        where: { installationId: BigInt(repoPayload.installation.id) },
      });

      if (connection) {
        // Delete removed repos and all their data (files, deps, freshness cascade via Prisma)
        if (repoPayload.repositories_removed.length > 0) {
          const githubRepoIds = repoPayload.repositories_removed.map((r) => BigInt(r.id));
          await prisma.repository.deleteMany({
            where: { orgId: connection.orgId, githubRepoId: { in: githubRepoIds } },
          });
          fastify.log.info(
            { removed: repoPayload.repositories_removed.map((r) => r.full_name) },
            "Removed repos and their data",
          );
        }

        // Trigger ingestion for newly added repos
        if (repoPayload.repositories_added.length > 0) {
          await githubQueue.add(JOBS.INGEST_REPOS, {
            orgId: connection.orgId,
            installationId: repoPayload.installation.id,
          });
          fastify.log.info(
            { added: repoPayload.repositories_added.map((r) => r.full_name) },
            "Triggered ingestion for new repos",
          );
        }
      }

      return reply.code(200).send({ received: true });
    }

      return reply.code(200).send({ received: true });
    });
  });
}
