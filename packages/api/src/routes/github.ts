import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  JOBS,
  SYNC_STATUS,
  SYNC_STALE_MINUTES,
  parseCommitKind,
  truncateCommitHeadline,
  enqueue,
  deriveJobId,
  GitHubInstallationPayloadSchema,
  GitHubInstallationRepositoriesPayloadSchema,
  GitHubPullRequestPayloadSchema,
  GitHubPushPayloadSchema,
} from "@antatlas/shared";
import { generateInstallUrl, verifyWebhookSignature, getInstallationToken, getInstallation, listInstallationRepos } from "../services/github.service.js";
import {
  githubQueue,
  webhookQueue,
  validateIngestReposPayload,
  architectureQueue,
  llmQueue,
  freshnessQueue,
} from "../services/queue.service.js";
import { orgContext, resolveOrg } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { recordAuditEvent } from "../lib/audit.js";
import type {
  GitHubInstallationPayload,
  GitHubInstallationRepositoriesPayload,
  GitHubPullRequestPayload,
  GitHubPushPayload,
  ProcessPushEventPayload,
  PushCommit,
} from "@antatlas/shared";

import { prisma } from "../lib/prisma.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface CredsPageInput {
  appId: string;
  appName: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  pem: string;
}

function renderCredsPage(creds: CredsPageInput): string {
  const fields: Array<{ label: string; envVar: string; value: string; multiline?: boolean }> = [
    { label: "App ID", envVar: "GITHUB_APP_ID", value: creds.appId },
    { label: "App Name", envVar: "GITHUB_APP_NAME", value: creds.appName },
    { label: "Client ID", envVar: "GITHUB_CLIENT_ID", value: creds.clientId },
    { label: "Client Secret", envVar: "GITHUB_CLIENT_SECRET", value: creds.clientSecret },
    { label: "Webhook Secret", envVar: "GITHUB_WEBHOOK_SECRET", value: creds.webhookSecret },
    { label: "Private Key", envVar: "GITHUB_APP_PRIVATE_KEY", value: creds.pem, multiline: true },
  ];
  const rows = fields
    .map((f) => {
      const safeVal = escapeHtml(f.value);
      const safeEnv = escapeHtml(f.envVar);
      const safeLabel = escapeHtml(f.label);
      const control = f.multiline
        ? `<textarea readonly rows="10" style="width:100%;font-family:monospace;font-size:12px;">${safeVal}</textarea>`
        : `<input readonly value="${safeVal}" style="width:100%;font-family:monospace;font-size:13px;padding:6px;" />`;
      return `<div style="margin:16px 0;"><label style="display:block;font-weight:600;margin-bottom:4px;">${safeLabel} <span style="font-weight:400;color:#666;font-family:monospace;font-size:12px;">(${safeEnv})</span></label>${control}</div>`;
    })
    .join("");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>GitHub App Created</title><meta name="robots" content="noindex,nofollow"></head>
<body style="font-family:system-ui,sans-serif;max-width:760px;margin:32px auto;padding:0 16px;">
<h1 style="margin:0 0 8px;">GitHub App Created</h1>
<div style="background:#fff4e5;border-left:4px solid #f59e00;padding:12px 16px;margin:16px 0;">
<strong>Copy these credentials now.</strong> They are shown once and are not stored on AntAtlas. GitHub will not show them again — if you close this page without saving them you will need to regenerate the secrets.
</div>
<p style="color:#444;">Paste each value into your <code>.env</code> file under the env-var name shown next to the label.</p>
${rows}
<p style="color:#888;font-size:13px;margin-top:24px;">After saving, you can close this tab.</p>
</body></html>`;
}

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
    fastify.log.info(
      {
        app_id: data.id,
        app_name: data.name,
        app_slug: data.slug,
        client_id: data.client_id,
        has_client_secret: typeof data.client_secret === "string" && data.client_secret.length > 0,
        has_webhook_secret: typeof data.webhook_secret === "string" && data.webhook_secret.length > 0,
        has_pem: typeof data.pem === "string" && data.pem.length > 0,
      },
      "github app manifest conversion ok (secrets present, not logged)",
    );

    return reply
      .header("Cache-Control", "no-store")
      .type("text/html")
      .send(
        renderCredsPage({
          appId: String(data.id ?? ""),
          appName: String(data.name ?? ""),
          clientId: String(data.client_id ?? ""),
          clientSecret: String(data.client_secret ?? ""),
          webhookSecret: String(data.webhook_secret ?? ""),
          pem: String(data.pem ?? ""),
        }),
      );
  });

  // GET /api/v1/github/install-url — authenticated, no org required
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.get("/api/v1/github/install-url", async (request, reply) => {
      const url = generateInstallUrl(request.userId);
      return reply.send({ url });
    });

    // Sprint item 4 — `/github/status` uses `resolveOrg` (soft miss → returns
    // {connected:false}) so a Clerk-multi-org user sees the *active* org's
    // GitHub status, not "first org owned by this user".
    app.get("/api/v1/github/status", async (request, reply) => {
      const org = await resolveOrg(request);
      if (!org) return reply.send({ connected: false });
      const connection = await prisma.gitHubConnection.findUnique({
        where: { orgId: org.id },
        select: {
          accountLogin: true,
          originallyConnectedByClerkUserId: true,
          lastRefreshedByClerkUserId: true,
          lastTokenRefreshAt: true,
        },
      });
      return reply.send({
        connected: !!connection,
        accountLogin: connection?.accountLogin ?? null,
        // A6 — surface attribution so Settings UI can render "Connected
        // by <X> — last refreshed <Y>". Both ids and the timestamp may
        // be null on pre-A4 connections; the UI renders "Unknown".
        originallyConnectedByClerkUserId: connection?.originallyConnectedByClerkUserId ?? null,
        lastRefreshedByClerkUserId: connection?.lastRefreshedByClerkUserId ?? null,
        lastTokenRefreshAt: connection?.lastTokenRefreshAt ?? null,
      });
    });

    // S1.2 — last-sync surface for the Freshness page's dual-timestamp
    // tooltip + GitHub stepper. Composes signals from existing tables
    // (no new schema needed):
    //   • lastSyncedAt = MAX(repository.lastSyncedAt) across the org
    //   • activeJob   = any org-scoped syncJob currently `active`,
    //                   exposing progress (0-100) + startedAt
    // The frontend polls this at 3s while activeJob != null, 30s otherwise.
    app.get("/api/v1/github/last-sync", async (request, reply) => {
      const org = await resolveOrg(request);
      if (!org) return reply.send({ connected: false });
      const connection = await prisma.gitHubConnection.findUnique({
        where: { orgId: org.id },
        select: { id: true },
      });
      if (!connection) return reply.send({ connected: false });

      const [latestRepo, activeJob, queueCounts] = await Promise.all([
        prisma.repository.findFirst({
          where: { orgId: org.id, lastSyncedAt: { not: null } },
          orderBy: { lastSyncedAt: "desc" },
          select: { lastSyncedAt: true },
        }),
        prisma.syncJob.findFirst({
          where: { orgId: org.id, scope: "org", status: SYNC_STATUS.ACTIVE },
          orderBy: { startedAt: "desc" },
          select: { progress: true, startedAt: true },
        }),
        // S5 — `analyzing` signal. After `ingestRepos` marks the sync_job
        // done, the post-ingest chain (`extractDependencies` →
        // `buildArchitecture` → `linkDocsToCode` → `computeFreshness`)
        // keeps running for a few more seconds. We surface that as
        // `analyzing` so the dashboard pill stays up until the table is
        // browsable.
        //
        // Win #18 — `llmQueue` is intentionally EXCLUDED from
        // `analyzing`. The drafter (generateDocUpdateDraft) lives there
        // and takes 14-30s — that's NOT a reason to block the dashboard,
        // since `DocFreshnessState.state` was already written by
        // computeFreshness before the drafter started. Drafter progress
        // surfaces per-row via the proposal's draftedAt/draftError
        // fields. We DO still surface `draftsInFlight` separately for
        // telemetry / future per-row UX hints.
        //
        // NOTE: this is org-coarse (BullMQ doesn't filter `getJobCounts`
        // by job-data). For local-dev / single-tenant pilots that matches
        // user expectation; under multi-tenant load the cross-org bleed
        // would need a `phase` column on `sync_jobs` instead. Out of
        // scope here.
        Promise.all([
          githubQueue.getJobCounts("active", "waiting"),
          architectureQueue.getJobCounts("active", "waiting"),
          llmQueue.getJobCounts("active", "waiting"),
          freshnessQueue.getJobCounts("active", "waiting"),
        ]),
      ]);

      const [githubCounts, archCounts, llmCounts, freshCounts] = queueCounts;
      const ingestInFlight =
        (githubCounts.active ?? 0) +
        (githubCounts.waiting ?? 0) +
        (archCounts.active ?? 0) +
        (archCounts.waiting ?? 0) +
        (freshCounts.active ?? 0) +
        (freshCounts.waiting ?? 0);
      const draftsInFlight = (llmCounts.active ?? 0) + (llmCounts.waiting ?? 0);
      const analyzing = activeJob == null && ingestInFlight > 0;

      return reply.send({
        connected: true,
        lastSyncedAt: latestRepo?.lastSyncedAt ?? null,
        activeJob: activeJob
          ? { progress: activeJob.progress, startedAt: activeJob.startedAt }
          : null,
        analyzing,
        // Win #18 — drafter / writeback / linker queue. Pure telemetry;
        // does NOT control the global pill (per-row state owns that UX).
        draftsInFlight,
      });
    });
  });

  // Sprint item 4 — the three endpoints below all 404 when there is no org,
  // so they can safely sit behind `orgContext` (which does the same lookup
  // and 404, but via the canonical multi-org-aware resolver).
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/github/manage-url — URL to manage repo access on GitHub (opens in new tab)
    app.get("/api/v1/github/manage-url", async (request, reply) => {
      const connection = await prisma.gitHubConnection.findUnique({ where: { orgId: request.org.id } });
      if (!connection) return reply.code(404).send({ error: "GitHub not connected" });
      const url = `https://github.com/settings/installations/${connection.installationId}`;
      return reply.send({ url });
    });

    // POST /api/v1/github/sync-repos — reconcile DB repos with current GitHub installation access
    app.post("/api/v1/github/sync-repos", { preHandler: requireRole("Approver") }, async (request, reply) => {
      const connection = await prisma.gitHubConnection.findUnique({ where: { orgId: request.org.id } });
      if (!connection) return reply.code(400).send({ error: "GitHub not connected" });

      // Duplicate guard — reject if an org-wide sync is already active
      const existing = await prisma.syncJob.findFirst({
        where: { orgId: request.org.id, scope: "org", status: SYNC_STATUS.ACTIVE },
      });
      if (existing) return reply.code(409).send({ error: "Sync already in progress" });

      const token = await getInstallationToken(connection.installationId);
      const ghRepos = await listInstallationRepos(token);
      const activeIds = ghRepos.map((r) => BigInt(r.id));

      // Pre-fix bug (May 2026): we used to deleteMany notIn activeIds
      // here. That assumed listInstallationRepos always returns the
      // *intent* set, but GitHub's "Manage access" UI lets a user
      // accidentally restrict the App's access (toggle checkboxes vs.
      // add) — when that happens, ghRepos shrinks and we'd wipe every
      // previously-mapped repo without warning. Sync now's expected
      // semantics are "add newly-accessible repos"; reconciling repos
      // that lost access is a separate concern. We compute the
      // candidate stale set so the response can surface it without
      // taking destructive action server-side.
      const allDbRepos = await prisma.repository.findMany({
        where: { orgId: request.org.id },
        select: { id: true, githubRepoId: true },
      });
      const activeIdSet = new Set(activeIds.map((id) => id.toString()));
      const staleRepoIds = allDbRepos
        .filter((r) => !activeIdSet.has(r.githubRepoId.toString()))
        .map((r) => r.id);

      // Find which GitHub repos are NEW (not yet in our DB). The user
      // clicked "Manage access on GitHub → Sync now" expecting the just-
      // added repos to be ingested, not a full org-wide re-walk. We pass
      // only the new githubRepoIds to the worker; existing repos are
      // untouched.
      const existingDbRepos = await prisma.repository.findMany({
        where: { orgId: request.org.id, githubRepoId: { in: activeIds } },
        select: { githubRepoId: true },
      });
      const existingSet = new Set(existingDbRepos.map((r) => r.githubRepoId.toString()));
      const newGithubRepoIds = ghRepos
        .filter((r) => !existingSet.has(BigInt(r.id).toString()))
        .map((r) => String(r.id));

      // Create sync job row and queue ingestion ONLY when there are new
      // repos. If the user only revoked access to existing repos (the
      // deleteMany above handled that) and added nothing new, we return
      // queued:false so the dashboard doesn't spin without reason.
      let syncJobId: string | null = null;
      const queued = newGithubRepoIds.length > 0;
      if (queued) {
        const syncJob = await prisma.syncJob.create({
          data: { orgId: request.org.id, scope: "org" },
        });
        syncJobId = syncJob.id;
        const enqueuePayload = {
          orgId: request.org.id,
          installationId: Number(connection.installationId),
          syncJobId: syncJob.id,
          githubRepoIds: newGithubRepoIds,
        };
        validateIngestReposPayload(enqueuePayload);
        await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, {
          request,
          opts: {
            jobId: deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: request.org.id }),
          },
        });
      }

      const repos = await prisma.repository.findMany({
        where: { orgId: request.org.id },
        orderBy: { updatedAt: "desc" },
        select: { id: true, name: true, fullName: true, language: true, fileCount: true, lastSyncedAt: true },
      });

      // C4 — audit only when an actual sync was queued (no-op reconcile
      // doesn't need a row; the staleRepoIds case is just a read).
      if (queued) {
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "github.sync.requested",
          metadata: {
            newRepoCount: newGithubRepoIds.length,
            syncJobId,
            staleRepoCount: staleRepoIds.length,
          },
        });
      }

      return reply.send({
        repos,
        queued,
        syncJobId,
        newRepoCount: newGithubRepoIds.length,
        // Repos in the DB whose GitHub access has been revoked. Surfaced
        // so the dashboard can show a "review repos that lost access"
        // banner; we never auto-delete here. Empty when nothing is
        // stale.
        staleRepoIds,
      });
    });

    // GET /api/v1/github/sync-status — active/recent sync jobs for the org
    app.get("/api/v1/github/sync-status", async (request, reply) => {
      // Mark stale active jobs (>10 min) as failed
      const staleThreshold = new Date(Date.now() - SYNC_STALE_MINUTES * 60_000);
      await prisma.syncJob.updateMany({
        where: { orgId: request.org.id, status: SYNC_STATUS.ACTIVE, startedAt: { lt: staleThreshold } },
        data: { status: SYNC_STATUS.FAILED, error: "Timed out", completedAt: new Date() },
      });

      const jobs = await prisma.syncJob.findMany({
        where: { orgId: request.org.id, startedAt: { gt: new Date(Date.now() - 24 * 60 * 60_000) } },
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

    app.post("/api/v1/github/callback", { preHandler: requireRole("Owner") }, async (request, reply) => {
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

      // A4 — split attribution. `originallyConnectedByClerkUserId` is set
      // only in the create path so it captures the FIRST initiator and
      // never moves — that's the "at-risk-on-departure" signal. The
      // `lastRefreshedByClerkUserId` and `lastTokenRefreshAt` update on
      // every OAuth completion so Settings UI can show "Last refreshed by
      // X — Yd ago" without losing the original connector.
      const nowOauth = new Date();
      await prisma.gitHubConnection.upsert({
        where: { orgId: request.org.id },
        create: {
          orgId: request.org.id,
          installationId: BigInt(body.installationId),
          accountLogin,
          accountType,
          permissions: body.permissions,
          originallyConnectedByClerkUserId: request.userId,
          lastRefreshedByClerkUserId: request.userId,
          lastTokenRefreshAt: nowOauth,
        },
        update: {
          installationId: BigInt(body.installationId),
          accountLogin,
          accountType,
          permissions: body.permissions,
          lastRefreshedByClerkUserId: request.userId,
          lastTokenRefreshAt: nowOauth,
        },
      });

      const syncJob = await prisma.syncJob.create({
        data: { orgId: request.org.id, scope: "org" },
      });

      const enqueuePayload = {
        orgId: request.org.id,
        installationId: body.installationId,
        syncJobId: syncJob.id,
      };
      validateIngestReposPayload(enqueuePayload);
      await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, {
        request,
        opts: {
          jobId: deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: request.org.id }),
        },
      });

      // B7 — audit github connect. Security-relevant: identifies who
      // brought a Github account under AntAtlas's control for this org.
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId,
        action: "github.connected",
        entityType: "github_connection",
        metadata: {
          installationId: body.installationId,
          accountLogin,
          accountType,
          syncJobId: syncJob.id,
        },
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

    // J1 — diagnostic log on every inbound attempt, BEFORE the signature
    // check. Without this, failed deliveries (URL mismatch, secret drift,
    // signature regression) are silent in our logs. Trust note: we log
    // headers + signature-match outcome + payload-size only — NEVER the
    // raw body. Body bytes are PR titles + diff metadata we don't need
    // in structured logs.
    //
    // ATL-049 — adds `action: "webhook.github.received"` so this log line
    // is grep-able alongside the other 4 handler action logs (org.create,
    // repo.refresh, freshness.refresh, proposal.approve/dismiss). Keeps
    // the existing message string + `eventType` field for back-compat
    // with the J1 regression test.
    const eventTypeHeader = request.headers["x-github-event"] as string | undefined;
    const deliveryId = request.headers["x-github-delivery"] as string | undefined;
    const signatureValid = !!signature && verifyWebhookSignature(rawBody, signature);
    fastify.log.info(
      {
        action: "webhook.github.received",
        orgId: null,
        eventType: eventTypeHeader ?? null,
        deliveryId: deliveryId ?? null,
        bodyBytes: rawBody.length,
        hasSignature: !!signature,
        signatureValid,
      },
      "github.webhook.received",
    );

    if (!signature || !signatureValid) {
      return reply.code(401).send({ error: "Invalid webhook signature" });
    }

    const eventType = eventTypeHeader ?? "";
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }

    if (eventType === "installation") {
      // ATL-016 — Zod-validate. ZodError → 400 + structured log; never the body.
      let installPayload;
      try {
        installPayload = GitHubInstallationPayloadSchema.parse(payload);
      } catch (err) {
        fastify.log.warn(
          {
            action: "webhook.validation_failed",
            eventType,
            deliveryId: deliveryId ?? null,
            message: err instanceof Error ? err.message : String(err),
          },
          "GitHub installation webhook validation failed",
        );
        return reply.code(400).send({ error: "Invalid webhook body" });
      }
      fastify.log.info(
        { action: installPayload.action, installationId: installPayload.installation.id },
        "GitHub installation event",
      );
      // When the user uninstalls the GitHub App, GitHub fires `installation`
      // with action="deleted". Without cleanup, the row stays in our DB and
      // the dashboard keeps showing "Connected" for a vanished installation.
      if (installPayload.action === "deleted") {
        const deleted = await prisma.gitHubConnection.deleteMany({
          where: { installationId: BigInt(installPayload.installation.id) },
        });
        fastify.log.info(
          { installationId: installPayload.installation.id, removed: deleted.count },
          "GitHub App uninstalled — connection row(s) deleted",
        );
      }
      // installation.created is handled by the explicit /github/callback flow
      // (the user is redirected back from GitHub with installation_id).
      return reply.code(200).send({ received: true });
    }

    if (eventType === "pull_request") {
      let prPayload;
      try {
        prPayload = GitHubPullRequestPayloadSchema.parse(payload);
      } catch (err) {
        fastify.log.warn(
          {
            action: "webhook.validation_failed",
            eventType,
            deliveryId: deliveryId ?? null,
            message: err instanceof Error ? err.message : String(err),
          },
          "GitHub pull_request webhook validation failed",
        );
        return reply.code(400).send({ error: "Invalid webhook body" });
      }
      if (prPayload.action === "closed" && prPayload.pull_request.merged) {
        // Find org by GitHub repo ID
        const repo = await prisma.repository.findFirst({
          where: { githubRepoId: BigInt(prPayload.repository.id) },
        });

        if (repo) {
          await enqueue(
            webhookQueue,
            JOBS.PROCESS_PR_WEBHOOK,
            {
              orgId: repo.orgId,
              repoId: repo.id,
              prNumber: prPayload.number,
              prTitle: prPayload.pull_request.title,
              prAuthor: prPayload.pull_request.user.login,
              mergedAt: prPayload.pull_request.merged_at!,
              changedFiles: [], // worker fetches the actual files
            },
            {
              request,
              opts: {
                jobId: deriveJobId({
                  jobName: JOBS.PROCESS_PR_WEBHOOK,
                  // deliveryId resolved at the top of the webhook handler.
                  deliveryId: deliveryId ?? `pr-fallback:${prPayload.number}:${prPayload.pull_request.merged_at}`,
                }),
              },
            },
          );
          fastify.log.info(
            { prNumber: prPayload.number, repoFullName: prPayload.repository.full_name },
            "PR merge queued for processing",
          );
        }
      }
      return reply.code(200).send({ received: true });
    }

    if (eventType === "push") {
      let pushPayload;
      try {
        pushPayload = GitHubPushPayloadSchema.parse(payload);
      } catch (err) {
        fastify.log.warn(
          {
            action: "webhook.validation_failed",
            eventType,
            deliveryId: deliveryId ?? null,
            message: err instanceof Error ? err.message : String(err),
          },
          "GitHub push webhook validation failed",
        );
        return reply.code(400).send({ error: "Invalid webhook body" });
      }

      // Skip branch create/delete and tag pushes carrying no commits — nothing
      // useful to ingest into the event log.
      if (pushPayload.created || pushPayload.deleted || pushPayload.commits.length === 0) {
        return reply.code(200).send({ received: true });
      }

      const repo = await prisma.repository.findFirst({
        where: { githubRepoId: BigInt(pushPayload.repository.id) },
      });
      if (!repo) {
        return reply.code(200).send({ received: true });
      }

      // Branch creation reports `before = "0000…0000"`. Treat as null parent.
      const beforeSha = /^0+$/.test(pushPayload.before) ? null : pushPayload.before;

      // Within a single push, GitHub orders commits oldest → newest. Each
      // commit's parent is the previous commit's sha; the first commit's
      // parent is the `before` sha of the push (null for branch creation).
      // Merge commits have multiple parents; we record only parent[0] (the
      // branch tip), which is what diff-based downstream signals need.
      const commits: PushCommit[] = pushPayload.commits.map((c, i) => {
        const addedPaths = c.added ?? [];
        const removedPaths = c.removed ?? [];
        const modifiedPaths = c.modified ?? [];
        return {
          sha: c.id,
          parentSha: i === 0 ? beforeSha : pushPayload.commits[i - 1]!.id,
          authorLogin: c.author.username ?? null,
          // Git author name from the webhook payload. Always present in the
          // commit's git data; populated even when GitHub can't link the email
          // to an account so the UI doesn't have to render "unknown author".
          authorName: c.author.name ?? null,
          authoredAt: c.timestamp,
          // P2.8 — parse commit-kind from the headline.
          // P2.2 (2026-05-14) — fall back to filesChanged heuristic when
          // the headline isn't conventional-commit-shaped. Rescues docs/
          // test/chore/ci commits whose author never adopted the prefix
          // convention.
          commitKind: parseCommitKind(c.message, [
            ...addedPaths,
            ...removedPaths,
            ...modifiedPaths,
          ]),
          // S1.1 — keep the trimmed headline (≤200 chars). Body is dropped
          // at the route boundary so we never enqueue source-content text.
          commitHeadline: truncateCommitHeadline(c.message),
          addedPaths,
          removedPaths,
          modifiedPaths,
        };
      });

      const jobPayload: ProcessPushEventPayload = {
        orgId: repo.orgId,
        repoId: repo.id,
        ref: pushPayload.ref,
        beforeSha,
        afterSha: pushPayload.after,
        commits,
      };

      await enqueue(webhookQueue, JOBS.PROCESS_PUSH_EVENT, jobPayload, {
        request,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.PROCESS_PUSH_EVENT,
            // GitHub re-deliveries reuse the X-GitHub-Delivery UUID — perfect dedup key.
            deliveryId: deliveryId ?? `push-fallback:${pushPayload.repository.id}:${pushPayload.after}`,
          }),
        },
      });

      fastify.log.info(
        {
          ref: pushPayload.ref,
          commitCount: commits.length,
          repoFullName: pushPayload.repository.full_name,
        },
        "Push event queued for processing",
      );

      return reply.code(200).send({ received: true });
    }

    if (eventType === "installation_repositories") {
      let repoPayload;
      try {
        repoPayload = GitHubInstallationRepositoriesPayloadSchema.parse(payload);
      } catch (err) {
        fastify.log.warn(
          {
            action: "webhook.validation_failed",
            eventType,
            deliveryId: deliveryId ?? null,
            message: err instanceof Error ? err.message : String(err),
          },
          "GitHub installation_repositories webhook validation failed",
        );
        return reply.code(400).send({ error: "Invalid webhook body" });
      }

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
          const enqueuePayload = {
            orgId: connection.orgId,
            installationId: repoPayload.installation.id,
          };
          validateIngestReposPayload(enqueuePayload);
          await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, {
            request,
            opts: {
              jobId: deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: connection.orgId }),
            },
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
