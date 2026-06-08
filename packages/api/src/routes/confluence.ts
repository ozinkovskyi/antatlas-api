import type { FastifyInstance } from "fastify";

import { Redis } from "ioredis";
import {
  encrypt,
  decrypt,
  JOBS,
  listSpaces,
  enqueue,
  deriveJobId,
  ConfluenceWebhookBodySchema,
  type ConfluencePageEventType,
  type ProcessConfluencePageEventPayload,
} from "@antatlas/shared";
import { config } from "../config.js";
import {
  generateStateToken,
  generateAuthUrl,
  exchangeCodeForTokens,
  getCloudId,
  verifyConfluenceWebhookSignature,
} from "../services/confluence.service.js";
import { confluenceQueue, webhookQueue } from "../services/queue.service.js";
import { orgContext, resolveOrg } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { recordAuditEvent } from "../lib/audit.js";
import { refreshLifecycle } from "../lib/refreshLifecycle.js";

// P2.2 — Atlassian REST-API webhook event names we react to. Anything else
// is logged and dropped at the route boundary — keeping our trust surface
// (and the worker's job mix) minimal.
const KNOWN_EVENT_TYPES = new Set<ConfluencePageEventType>([
  "page_created",
  "page_updated",
  "page_removed",
  "page_archived",
  "page_restored",
  "page_trashed",
]);

// ATL-016 — webhook body type now derived from
// `ConfluenceWebhookBodySchema` in @antatlas/shared/schemas/webhooks.
// The hand-written interface is gone; runtime parse below catches drift.

import { prisma } from "../lib/prisma.js";
const redis = new Redis({ host: config.REDIS_HOST, port: config.REDIS_PORT });
const STATE_TTL_SECONDS = 600; // 10 minutes

export async function confluenceRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/confluence/auth-url — Owner-only (initiates org-level OAuth)
    app.get("/api/v1/confluence/auth-url", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const state = generateStateToken();
      // A4 — pack the requesting user id alongside orgId so the unauthed
      // OAuth callback can attribute the new connection to whoever
      // initiated the flow. JSON-encoded so it can't collide with any
      // delimiter Clerk might one day adopt in user ids. The callback
      // also tolerates the older bare-orgId shape for in-flight OAuths
      // started before this code shipped.
      await redis.setex(
        `confluence_state:${state}`,
        STATE_TTL_SECONDS,
        JSON.stringify({ userId: request.userId, orgId: request.org.id }),
      );
      const url = generateAuthUrl(state);
      return reply.send({ url });
    });

    // GET /api/v1/confluence/spaces
    app.get("/api/v1/confluence/spaces", async (request, reply) => {
      const spaces = await prisma.confluenceSpace.findMany({
        where: { orgId: request.org.id },
        select: { id: true, confluenceSpaceId: true, key: true, name: true, type: true },
        orderBy: { name: "asc" },
      });
      return reply.send({ spaces });
    });

    // Sprint item 3 — diagnostic endpoint. Answers "is my deleted space
    // really still in the local DB, and what does Confluence say right now?"
    // without requiring the user to trigger a full refresh + wait for the
    // toast. Returns a four-way classification (upstreamOnly / localOnly /
    // renamed / matched) computed against a live `listSpaces` call.
    //
    // C1 — `listSpaces` now lives in @antatlas/shared so this route shares
    // the same client as the worker. The short-circuit below stays: this is
    // a diagnostic, and we'd rather tell the user to refresh than silently
    // trigger a token refresh from a read-only endpoint.
    app.get("/api/v1/confluence/spaces/diagnostic", async (request, reply) => {
      const connection = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
        select: { cloudId: true, accessToken: true, tokenExpiresAt: true },
      });
      if (!connection) {
        return reply.code(404).send({ error: "Confluence not connected" });
      }

      if (connection.tokenExpiresAt.getTime() < Date.now() - 60_000) {
        return reply.code(503).send({
          error: "TOKEN_EXPIRED",
          message: "Confluence access token expired. Trigger a Refresh first.",
        });
      }

      const accessToken = decrypt(connection.accessToken, config.ENCRYPTION_KEY);
      let upstream: Awaited<ReturnType<typeof listSpaces>>;
      try {
        upstream = await listSpaces(connection.cloudId, accessToken);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusMatch = msg.match(/(\d{3})/);
        return reply.code(502).send({
          error: "ATLASSIAN_LIST_SPACES_FAILED",
          status: statusMatch ? Number(statusMatch[1]) : 502,
          message: msg,
        });
      }

      const local = await prisma.confluenceSpace.findMany({
        where: { orgId: request.org.id },
        select: { id: true, confluenceSpaceId: true, key: true, name: true },
        orderBy: { name: "asc" },
      });

      const localByCsid = new Map(local.map((s) => [s.confluenceSpaceId, s]));
      const upstreamByCsid = new Map(upstream.map((s) => [s.id, s]));

      const upstreamOnly = upstream
        .filter((u) => !localByCsid.has(u.id))
        .map((u) => ({ confluenceSpaceId: u.id, key: u.key, name: u.name }));

      // localOnly = "what the next refresh's reconcile will DELETE". This is
      // the answer to "my deleted space is still in the table" — if it's in
      // this list, reconcile will remove it on next sync; if it's NOT, then
      // Atlassian is still returning it as `status=current`.
      const localOnly = local
        .filter((l) => !upstreamByCsid.has(l.confluenceSpaceId))
        .map((l) => ({ id: l.id, confluenceSpaceId: l.confluenceSpaceId, key: l.key, name: l.name }));

      const renamed = local
        .filter((l) => {
          const u = upstreamByCsid.get(l.confluenceSpaceId);
          return u && (u.key !== l.key || u.name !== l.name);
        })
        .map((l) => {
          const u = upstreamByCsid.get(l.confluenceSpaceId)!;
          return {
            confluenceSpaceId: l.confluenceSpaceId,
            local: { key: l.key, name: l.name },
            upstream: { key: u.key, name: u.name },
          };
        });

      return reply.send({
        upstream: upstream.map((u) => ({ confluenceSpaceId: u.id, key: u.key, name: u.name })),
        local: local.map((l) => ({
          id: l.id,
          confluenceSpaceId: l.confluenceSpaceId,
          key: l.key,
          name: l.name,
        })),
        upstreamOnly,
        localOnly,
        renamed,
      });
    });

  });

  // GET /api/v1/confluence/status — auth only, no orgContext (returns
  // connected:false if no org). Uses `resolveOrg` so a multi-org user
  // (Clerk org switched in the dashboard) sees status for the ACTIVE org,
  // not "first org owned by this Clerk user".
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);

    app.get("/api/v1/confluence/status", async (request, reply) => {
      const org = await resolveOrg(request);
      if (!org) return reply.send({ connected: false });

      // ATL-058 — chain state (stage/startedAt/finishedAt/error/cancelRequestedAt)
      // is owned by `sync_jobs` and read via the RefreshLifecycle aggregate.
      // The 8 ConfluenceConnection.sync* columns dropped in this migration;
      // we still surface the wire shape the frontend keys on (syncStage,
      // syncStartedAt, etc.) by projecting ChainStatus → the legacy names.
      //
      // Three fields have no direct ChainStatus equivalent and are explicitly
      // nulled for graceful UI degradation:
      //   - syncErrorSummary  (structured PartialError[] toast — retired)
      //   - syncDroppedAt     (collapsed into stage='dropped' + finishedAt)
      //   - syncDroppedReason (collapsed into stage='dropped' + error)
      // The frontend banner that keyed on syncDroppedAt is preserved by the
      // stage='dropped' branch in its own logic; a follow-up backlog item
      // can clean the wire shape once the UI migrates off the legacy keys.
      const connection = await prisma.confluenceConnection.findUnique({
        where: { orgId: org.id },
        select: {
          id: true,
          siteUrl: true,
          lastSyncedAt: true,
          syncPageTotal: true,
          syncPageProcessed: true,
          // A6 — connector attribution
          originallyConnectedByClerkUserId: true,
          lastRefreshedByClerkUserId: true,
          lastTokenRefreshAt: true,
        },
      });

      if (!connection) return reply.send({ connected: false });

      const chain = await refreshLifecycle.getStatus(org.id);

      return reply.send({
        connected: true,
        siteUrl: connection.siteUrl,
        lastSyncedAt: connection.lastSyncedAt,
        // Chain state projected from sync_jobs via RefreshLifecycle.
        syncStage: chain.stage,
        syncStartedAt: chain.startedAt,
        syncFinishedAt: chain.finishedAt,
        syncError: chain.error,
        syncCancelRequestedAt: chain.cancelRequestedAt,
        // Nulled-out fields — see comment block above for rationale.
        syncErrorSummary: null,
        syncDroppedAt: null,
        syncDroppedReason: null,
        // Per-page progress survives on ConfluenceConnection — NOT in drop set.
        syncPageTotal: connection.syncPageTotal,
        syncPageProcessed: connection.syncPageProcessed,
        // A6 — surface connector attribution for the Settings UI.
        originallyConnectedByClerkUserId: connection.originallyConnectedByClerkUserId,
        lastRefreshedByClerkUserId: connection.lastRefreshedByClerkUserId,
        lastTokenRefreshAt: connection.lastTokenRefreshAt,
      });
    });
  });

  // GET /api/v1/confluence/callback — OAuth redirect, no Clerk JWT (browser flow)
  fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/api/v1/confluence/callback",
    async (request, reply) => {
      const { code, state, error } = request.query;

      if (error) {
        fastify.log.warn({ error }, "Confluence OAuth denied by user");
        return reply.redirect(`${config.FRONTEND_URL}/settings?confluence_error=${encodeURIComponent(error)}`);
      }

      if (!code || !state) {
        return reply.code(400).send({ error: "Missing code or state parameter" });
      }

      // Validate state token from Redis. A4 stores JSON
      // `{userId, orgId}`; older state values were the bare orgId, so we
      // try JSON first and fall back to the legacy shape for pre-A4
      // OAuths still in flight after the deploy.
      const stateValue = await redis.get(`confluence_state:${state}`);
      if (!stateValue) {
        return reply.code(400).send({ error: "Invalid or expired state token" });
      }
      await redis.del(`confluence_state:${state}`);
      let initiatorUserId: string | null = null;
      let orgId: string;
      if (stateValue.startsWith("{")) {
        try {
          const parsed = JSON.parse(stateValue) as { userId?: string; orgId?: string };
          if (!parsed.orgId) {
            return reply.code(400).send({ error: "Invalid state payload" });
          }
          initiatorUserId = parsed.userId ?? null;
          orgId = parsed.orgId;
        } catch {
          return reply.code(400).send({ error: "Invalid state payload" });
        }
      } else {
        orgId = stateValue;
      }

      try {
        const tokens = await exchangeCodeForTokens(code);
        const resource = await getCloudId(tokens.access_token);

        const tokenExpiresAt = new Date(Date.now() + tokens.expires_in * 1000);
        const encryptedAccess = encrypt(tokens.access_token, config.ENCRYPTION_KEY);
        const encryptedRefresh = encrypt(tokens.refresh_token, config.ENCRYPTION_KEY);

        const existing = await prisma.confluenceConnection.findUnique({ where: { orgId }, select: { id: true } });

        // A4 — split attribution. `originally` set only in create path
        // (the first initiator stays even after re-OAuth); `lastRefreshed`
        // + `lastTokenRefreshAt` move on every successful callback.
        const nowOauth = new Date();
        await prisma.confluenceConnection.upsert({
          where: { orgId },
          create: {
            orgId,
            cloudId: resource.id,
            siteUrl: resource.url,
            accessToken: encryptedAccess,
            refreshToken: encryptedRefresh,
            tokenExpiresAt,
            scopes: tokens.scope.split(" "),
            originallyConnectedByClerkUserId: initiatorUserId,
            lastRefreshedByClerkUserId: initiatorUserId,
            lastTokenRefreshAt: nowOauth,
          },
          update: {
            cloudId: resource.id,
            siteUrl: resource.url,
            accessToken: encryptedAccess,
            refreshToken: encryptedRefresh,
            tokenExpiresAt,
            scopes: tokens.scope.split(" "),
            lastRefreshedByClerkUserId: initiatorUserId,
            lastTokenRefreshAt: nowOauth,
          },
        });

        await enqueue(confluenceQueue, JOBS.INGEST_CONFLUENCE, { orgId }, { request });

        // B7 — audit confluence connect. Initiator was packed into Redis
        // state by `auth-url` (A4); fall back to null when older state
        // values are accepted.
        await recordAuditEvent({
          prisma,
          orgId,
          userId: initiatorUserId,
          action: existing ? "confluence.reconnected" : "confluence.connected",
          entityType: "confluence_connection",
          metadata: { cloudId: resource.id, siteUrl: resource.url },
        });

        // Reconnect from settings → go back to settings; fresh connect → continue onboarding
        const redirectTo = existing
          ? `${config.FRONTEND_URL}/dashboard/settings?confluence_reconnected=true`
          : `${config.FRONTEND_URL}/onboarding?confluence_connected=true`;
        return reply.redirect(redirectTo);
      } catch (err) {
        fastify.log.error({ err }, "Confluence OAuth callback failed");
        return reply.redirect(`${config.FRONTEND_URL}/onboarding?confluence_error=callback_failed`);
      }
    },
  );

  // POST /api/v1/webhooks/confluence?orgId=<uuid> — NO Clerk auth, HMAC-verified.
  //
  // Atlassian REST-API webhooks are subscribed per-org against the URL
  // `/api/v1/webhooks/confluence?orgId=<uuid>`. The orgId scopes the event
  // to one ConfluenceConnection; the signature is HMAC SHA-256 against the
  // raw body using CONFLUENCE_WEBHOOK_SECRET.
  //
  // We trim the payload to {orgId, confluencePageId, eventType, occurredAt}
  // and discard the rest — the worker re-fetches via withEphemeralFetch so
  // we never persist the body. Subscription itself (POST /wiki/rest/api/
  // webhooks during OAuth callback) is deferred — operators register the
  // webhook manually for now.
  fastify.register(async (app) => {
    app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
      done(null, body);
    });

    app.post<{ Querystring: { orgId?: string } }>(
      "/api/v1/webhooks/confluence",
      async (request, reply) => {
        const secret = config.CONFLUENCE_WEBHOOK_SECRET;
        if (!secret) {
          // Endpoint is mounted but the operator hasn't configured a secret.
          // Refuse traffic loudly so a misconfigured deployment doesn't accept
          // unsigned events silently.
          return reply.code(503).send({ error: "Webhook receiver not configured" });
        }

        const rawBody = request.body as string;
        const signature = request.headers["x-hub-signature"] as string | undefined;
        if (!verifyConfluenceWebhookSignature(rawBody, signature, secret)) {
          return reply.code(401).send({ error: "Invalid webhook signature" });
        }

        const orgId = request.query.orgId;
        if (!orgId) {
          return reply.code(400).send({ error: "Missing orgId query parameter" });
        }

        // Confirm the org has an active Confluence connection — webhooks for
        // disconnected orgs are dropped without enqueuing a job (avoid wasted
        // worker cycles on a 404 fetch).
        const connection = await prisma.confluenceConnection.findUnique({
          where: { orgId },
          select: { id: true },
        });
        if (!connection) {
          fastify.log.warn({ orgId }, "Confluence webhook for org without connection — dropping");
          return reply.code(200).send({ received: true, dropped: "no_connection" });
        }

        let payload;
        try {
          const raw = JSON.parse(rawBody);
          // ATL-016 — Zod-validate. ZodError on missing fields / wrong types
          // surfaces as 400 below; bad JSON is still its own 400.
          payload = ConfluenceWebhookBodySchema.parse(raw);
        } catch (err) {
          const fields =
            err instanceof Error
              ? { error: "webhook.validation_failed", message: err.message }
              : { error: "Invalid JSON body" };
          fastify.log.warn({ orgId, ...fields }, "Confluence webhook body validation failed");
          return reply.code(400).send({ error: "Invalid webhook body" });
        }

        const eventType = payload.event as ConfluencePageEventType | undefined;
        if (!eventType || !KNOWN_EVENT_TYPES.has(eventType)) {
          fastify.log.info({ orgId, event: payload.event }, "Ignoring non-page Confluence webhook");
          return reply.code(200).send({ received: true, dropped: "unknown_event" });
        }

        const pageId = payload.page?.id;
        if (pageId == null) {
          return reply.code(400).send({ error: "Missing page.id in payload" });
        }

        const jobPayload: ProcessConfluencePageEventPayload = {
          orgId,
          confluencePageId: String(pageId),
          eventType,
          occurredAt: typeof payload.timestamp === "number" ? payload.timestamp : Date.now(),
        };
        await enqueue(webhookQueue, JOBS.PROCESS_CONFLUENCE_PAGE_EVENT, jobPayload, {
          request,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.PROCESS_CONFLUENCE_PAGE_EVENT,
              orgId,
              confluencePageId: jobPayload.confluencePageId,
              eventType: jobPayload.eventType,
              occurredAt: jobPayload.occurredAt,
            }),
          },
        });

        fastify.log.info(
          { orgId, confluencePageId: jobPayload.confluencePageId, eventType },
          "Confluence webhook accepted",
        );
        return reply.code(200).send({ received: true });
      },
    );
  });
}
