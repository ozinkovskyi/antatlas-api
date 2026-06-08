import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  NotFoundError,
  encrypt,
  JOBS,
  SYNC_STATUS,
  DEFAULT_FRESHNESS_CONFIG,
  resolveFreshnessConfig,
  enqueue,
  deriveJobId,
} from "@antatlas/shared";
import { config } from "../config.js";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { recordAuditEvent } from "../lib/audit.js";
import { resolveToggleForOrg } from "../lib/featureToggles.js";
import { resolveClerkUsers } from "../services/clerkUsers.service.js";
import {
  githubQueue,
  confluenceQueue,
  freshnessQueue,
  validateIngestReposPayload,
} from "../services/queue.service.js";

import { prisma } from "../lib/prisma.js";

const slackSchema = z.object({
  webhookUrl: z.string().url(),
  channelName: z.string().optional(),
});

// P2.4 / P2.5 / P2.6 / P2.7 / P2.10 — body schema for the freshness-config PUT.
// Every field is optional; only sent fields are written. Send `null` (or
// omit the field) to revert a single override back to the shared default.
const FILE_CATEGORIES = ["api", "schema", "doc", "other", "config", "infra", "test"] as const;
const freshnessConfigSchema = z.object({
  categoryWeights: z
    .record(z.enum(FILE_CATEGORIES), z.number().min(0).max(1))
    .nullable()
    .optional(),
  relevanceThreshold: z.number().min(0).max(1).nullable().optional(),
  driftingMaxDays: z.number().int().positive().nullable().optional(),
  noLLMMode: z.boolean().nullable().optional(),
  // P2.7 — retention TTLs in days. Positive integers enable the per-org
  // override; null reverts to the shared default. matchDecisionLog default
  // is "indefinite" → null is the default state.
  retainRepoChangeEventDays: z.number().int().positive().nullable().optional(),
  retainTrailEventDays: z.number().int().positive().nullable().optional(),
  retainSourceFetchAuditDays: z.number().int().positive().nullable().optional(),
  retainMatchDecisionLogDays: z.number().int().positive().nullable().optional(),
});

const championSchema = z.object({
  clerkUserId: z.string(),
  displayName: z.string().min(1),
  email: z.string().email().optional(),
  serviceName: z.string().min(1),
});

// D1 — LLM-features consent payload. Both fields are optional (PUT lets the
// caller toggle one without sending the other). `drafterTokenBudgetPerHour`
// is bounded to keep accidental "10x your bill" misclicks rare. Trust note:
// `docBodyToLLM` is a NEW outbound data class, NOT folded into noLLMMode —
// see schema comment at OrganizationSettings.docBodyToLLM.
//
// Win #23 — the UI surfaces an "Unlimited" toggle for operators who
// explicitly want no drafter cap (e.g. pilot orgs, internal dogfooding).
// The sentinel value `BUDGET_UNLIMITED_SENTINEL` is what the API stores
// when the toggle is on. The MAX is set just above the sentinel so a
// typo in a regular limit (1_000_001) is still rejected.
const LLM_FEATURES_BUDGET_MIN = 0;
export const BUDGET_UNLIMITED_SENTINEL = 2_000_000_000;
const LLM_FEATURES_BUDGET_MAX = BUDGET_UNLIMITED_SENTINEL;
// K3 — body-cap guardrails. Floor at 10KB so a typo of "100" doesn't
// silently abstain every drafter run. Ceiling at 500KB to keep Claude
// prompt costs bounded — beyond this, per-paragraph drafter mode (L3)
// is the better answer than just sending more body.
const LLM_FEATURES_BODY_CAP_MIN = 10_000;
const LLM_FEATURES_BODY_CAP_MAX = 500_000;
const llmFeaturesSchema = z.object({
  docBodyToLLM: z.boolean().optional(),
  drafterTokenBudgetPerHour: z
    .number()
    .int()
    .min(LLM_FEATURES_BUDGET_MIN)
    .max(LLM_FEATURES_BUDGET_MAX)
    .optional(),
  drafterMaxBodyBytes: z
    .number()
    .int()
    .min(LLM_FEATURES_BODY_CAP_MIN)
    .max(LLM_FEATURES_BODY_CAP_MAX)
    .optional(),
  // T1 — operator-only diagnostic. When true, the drafter emits a bounded
  // slice of Claude's raw response on validator-fail abstain. Off by
  // default; the operator flips it per-org when diagnosing a recurring
  // invalid-output abstain on a specific page.
  drafterDebugLogRawOnFailure: z.boolean().optional(),
});

export async function settingsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/settings
    app.get("/api/v1/settings", async (request, reply) => {
      const [github, confluence, slack, champions] = await Promise.all([
        prisma.gitHubConnection.findUnique({
          where: { orgId: request.org.id },
          select: {
            accountLogin: true,
            accountType: true,
            createdAt: true,
            installationId: true,
            // A6 — connector attribution for the Settings page.
            originallyConnectedByClerkUserId: true,
            lastRefreshedByClerkUserId: true,
            lastTokenRefreshAt: true,
          },
        }),
        prisma.confluenceConnection.findUnique({
          where: { orgId: request.org.id },
          select: {
            siteUrl: true,
            lastSyncedAt: true,
            scopes: true,
            originallyConnectedByClerkUserId: true,
            lastRefreshedByClerkUserId: true,
            lastTokenRefreshAt: true,
          },
        }),
        prisma.slackConnection.findUnique({
          where: { orgId: request.org.id },
          select: { channelName: true, updatedAt: true },
        }),
        prisma.champion.findMany({
          where: { orgId: request.org.id },
          select: { id: true, clerkUserId: true, displayName: true, email: true, serviceName: true },
        }),
      ]);

      // B1 — bulk-resolve Clerk display names for every attribution id
      // surfaced on this page (GitHub + Confluence originally/lastRefreshed).
      // Champion rows already carry displayName at write-time, so they
      // don't need the resolver.
      const attributionIds = [
        github?.originallyConnectedByClerkUserId,
        github?.lastRefreshedByClerkUserId,
        confluence?.originallyConnectedByClerkUserId,
        confluence?.lastRefreshedByClerkUserId,
      ];
      const names = await resolveClerkUsers(attributionIds);
      const enrich = (id: string | null | undefined) =>
        id ? { clerkUserId: id, displayName: names.get(id)?.displayName ?? id } : null;

      return reply.send({
        github: github
          ? {
              connected: true,
              ...github,
              installationId: Number(github.installationId),
              originallyConnectedBy: enrich(github.originallyConnectedByClerkUserId),
              lastRefreshedBy: enrich(github.lastRefreshedByClerkUserId),
            }
          : { connected: false },
        confluence: confluence
          ? {
              connected: true,
              ...confluence,
              originallyConnectedBy: enrich(confluence.originallyConnectedByClerkUserId),
              lastRefreshedBy: enrich(confluence.lastRefreshedByClerkUserId),
            }
          : { connected: false },
        slack: slack ? { connected: true, channelName: slack.channelName } : { connected: false },
        champions,
      });
    });

    // PUT /api/v1/settings/slack
    app.put("/api/v1/settings/slack", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const body = slackSchema.parse(request.body);
      const encryptedUrl = encrypt(body.webhookUrl, config.ENCRYPTION_KEY);

      await prisma.slackConnection.upsert({
        where: { orgId: request.org.id },
        create: {
          orgId: request.org.id,
          webhookUrl: encryptedUrl,
          channelName: body.channelName,
        },
        update: { webhookUrl: encryptedUrl, channelName: body.channelName },
      });

      // A7 — audit (best-effort). Webhook URL is intentionally NOT in
      // metadata: it's encrypted at rest and would leak via the audit
      // trail otherwise. We log only the channel name + presence flag.
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "settings.slack.updated",
        metadata: {
          hasChannelName: typeof body.channelName === "string" && body.channelName.length > 0,
        },
      });

      return reply.send({ success: true });
    });

    // POST /api/v1/settings/champions
    app.post("/api/v1/settings/champions", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const body = championSchema.parse(request.body);

      const champion = await prisma.champion.create({
        data: { orgId: request.org.id, ...body },
      });

      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "champion.created",
        entityType: "champion",
        entityId: champion.id,
        metadata: { serviceName: body.serviceName, clerkUserId: body.clerkUserId },
      });

      return reply.code(201).send({ champion });
    });

    // DELETE /api/v1/settings/champions/:id
    app.delete<{ Params: { id: string } }>(
      "/api/v1/settings/champions/:id",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const existing = await prisma.champion.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
        });

        if (!existing) throw new NotFoundError("Champion not found");

        await prisma.champion.delete({ where: { id: request.params.id } });

        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "champion.deleted",
          entityType: "champion",
          entityId: existing.id,
          metadata: { serviceName: existing.serviceName, clerkUserId: existing.clerkUserId },
        });

        return reply.code(204).send();
      },
    );

    // GET /api/v1/settings/freshness-config — current org overrides + the
    // shared defaults so the UI can show "default = 0.4 (using default)" or
    // "custom = 0.6". P2.4 / P2.5 / P2.6 / P2.10.
    app.get("/api/v1/settings/freshness-config", async (request, reply) => {
      const settings = await prisma.organizationSettings.findUnique({
        where: { orgId: request.org.id },
      });
      const resolved = resolveFreshnessConfig(settings);
      return reply.send({
        defaults: DEFAULT_FRESHNESS_CONFIG,
        overrides: settings
          ? {
              categoryWeights: settings.categoryWeights ?? null,
              relevanceThreshold: settings.relevanceThreshold ?? null,
              driftingMaxDays: settings.driftingMaxDays ?? null,
              noLLMMode: settings.noLLMMode,
              // P2.7 — retention TTL overrides.
              retainRepoChangeEventDays: settings.retainRepoChangeEventDays ?? null,
              retainTrailEventDays: settings.retainTrailEventDays ?? null,
              retainSourceFetchAuditDays: settings.retainSourceFetchAuditDays ?? null,
              retainMatchDecisionLogDays: settings.retainMatchDecisionLogDays ?? null,
            }
          : {
              categoryWeights: null,
              relevanceThreshold: null,
              driftingMaxDays: null,
              noLLMMode: false,
              retainRepoChangeEventDays: null,
              retainTrailEventDays: null,
              retainSourceFetchAuditDays: null,
              retainMatchDecisionLogDays: null,
            },
        resolved,
      });
    });

    // PUT /api/v1/settings/freshness-config — write per-org overrides.
    // Only the fields present in the body are written; `null` reverts that
    // field to the shared default.
    app.put("/api/v1/settings/freshness-config", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const body = freshnessConfigSchema.parse(request.body);
      const data: {
        categoryWeights?: Prisma.InputJsonValue | typeof Prisma.JsonNull;
        relevanceThreshold?: number | null;
        driftingMaxDays?: number | null;
        noLLMMode?: boolean;
        retainRepoChangeEventDays?: number | null;
        retainTrailEventDays?: number | null;
        retainSourceFetchAuditDays?: number | null;
        retainMatchDecisionLogDays?: number | null;
      } = {};
      if ("categoryWeights" in body) {
        data.categoryWeights =
          body.categoryWeights === null
            ? Prisma.JsonNull
            : (body.categoryWeights as unknown as Prisma.InputJsonValue);
      }
      if ("relevanceThreshold" in body) {
        data.relevanceThreshold = body.relevanceThreshold ?? null;
      }
      if ("driftingMaxDays" in body) {
        data.driftingMaxDays = body.driftingMaxDays ?? null;
      }
      if ("noLLMMode" in body && body.noLLMMode !== null) {
        data.noLLMMode = body.noLLMMode;
      }
      // P2.7 — retention TTL passes through. Send positive int to override,
      // null to revert.
      if ("retainRepoChangeEventDays" in body) {
        data.retainRepoChangeEventDays = body.retainRepoChangeEventDays ?? null;
      }
      if ("retainTrailEventDays" in body) {
        data.retainTrailEventDays = body.retainTrailEventDays ?? null;
      }
      if ("retainSourceFetchAuditDays" in body) {
        data.retainSourceFetchAuditDays = body.retainSourceFetchAuditDays ?? null;
      }
      if ("retainMatchDecisionLogDays" in body) {
        data.retainMatchDecisionLogDays = body.retainMatchDecisionLogDays ?? null;
      }

      await prisma.organizationSettings.upsert({
        where: { orgId: request.org.id },
        create: { orgId: request.org.id, ...data },
        update: data,
      });

      // A7 — audit the touched-fields list (not the values themselves;
      // categoryWeights/threshold/etc. are queryable directly).
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "settings.freshness.updated",
        metadata: { changedFields: Object.keys(data) },
      });

      const settings = await prisma.organizationSettings.findUnique({
        where: { orgId: request.org.id },
      });
      return reply.send({ resolved: resolveFreshnessConfig(settings) });
    });

    // GET /api/v1/settings/llm-features — D1 + F2. Returns:
    //   • docBodyToLLM             — per-org consent flag (default false)
    //   • drafterTokenBudgetPerHour — per-org hourly budget (default 10K)
    //   • confluenceWritebackEnabled — read-only, server-wide env flag.
    //     The frontend uses this to decide whether to enable the Approve
    //     button. The server-side approve route is authoritative — it
    //     re-checks the flag and returns 503 if the env flag flips off
    //     between page-load and click.
    app.get("/api/v1/settings/llm-features", async (request, reply) => {
      const [settings, writebackEnabled] = await Promise.all([
        prisma.organizationSettings.findUnique({
          where: { orgId: request.org.id },
          select: {
            docBodyToLLM: true,
            drafterTokenBudgetPerHour: true,
            drafterMaxBodyBytes: true,
            drafterDebugLogRawOnFailure: true,
          },
        }),
        // ADR-004 — read via the toggle resolver instead of `config.*`.
        resolveToggleForOrg(prisma, request.org.id, "CONFLUENCE_DRAFT_WRITEBACK"),
      ]);
      return reply.send({
        docBodyToLLM: settings?.docBodyToLLM ?? false,
        drafterTokenBudgetPerHour: settings?.drafterTokenBudgetPerHour ?? 10000,
        drafterMaxBodyBytes: settings?.drafterMaxBodyBytes ?? 100000,
        drafterDebugLogRawOnFailure: settings?.drafterDebugLogRawOnFailure ?? false,
        confluenceWritebackEnabled: writebackEnabled,
      });
    });

    // PUT /api/v1/settings/llm-features — D1. Mutates any of the three
    // org-level LLM fields. Only sent keys are written (partial update).
    // docBodyToLLM is a SEPARATE consent from noLLMMode — see system
    // design memo §2.
    app.put("/api/v1/settings/llm-features", { preHandler: requireRole("Owner") }, async (request, reply) => {
      const body = llmFeaturesSchema.parse(request.body ?? {});
      const data: {
        docBodyToLLM?: boolean;
        drafterTokenBudgetPerHour?: number;
        drafterMaxBodyBytes?: number;
        drafterDebugLogRawOnFailure?: boolean;
      } = {};
      if ("docBodyToLLM" in body && body.docBodyToLLM !== undefined) {
        data.docBodyToLLM = body.docBodyToLLM;
      }
      if (
        "drafterTokenBudgetPerHour" in body &&
        body.drafterTokenBudgetPerHour !== undefined
      ) {
        data.drafterTokenBudgetPerHour = body.drafterTokenBudgetPerHour;
      }
      if (
        "drafterMaxBodyBytes" in body &&
        body.drafterMaxBodyBytes !== undefined
      ) {
        data.drafterMaxBodyBytes = body.drafterMaxBodyBytes;
      }
      if (
        "drafterDebugLogRawOnFailure" in body &&
        body.drafterDebugLogRawOnFailure !== undefined
      ) {
        data.drafterDebugLogRawOnFailure = body.drafterDebugLogRawOnFailure;
      }
      await prisma.organizationSettings.upsert({
        where: { orgId: request.org.id },
        create: { orgId: request.org.id, ...data },
        update: data,
      });

      // B7 — audit LLM-features changes. Security-relevant: docBodyToLLM
      // flips consent for sending Confluence page bodies to Claude. The
      // changed-fields list is the auditable signal; values are queryable
      // directly from the OrganizationSettings table.
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "settings.llm_features.updated",
        metadata: { changedFields: Object.keys(data) },
      });

      const settings = await prisma.organizationSettings.findUnique({
        where: { orgId: request.org.id },
        select: {
          docBodyToLLM: true,
          drafterTokenBudgetPerHour: true,
          drafterMaxBodyBytes: true,
          drafterDebugLogRawOnFailure: true,
        },
      });
      return reply.send({
        docBodyToLLM: settings?.docBodyToLLM ?? false,
        drafterTokenBudgetPerHour: settings?.drafterTokenBudgetPerHour ?? 10000,
        drafterMaxBodyBytes: settings?.drafterMaxBodyBytes ?? 100000,
        drafterDebugLogRawOnFailure: settings?.drafterDebugLogRawOnFailure ?? false,
      });
    });

    // GET /api/v1/settings/retention/last-run — P3.B.7. Returns the most
    // recent RetentionSweepRun row for the caller's org so the Settings
    // → Data retention panel can show "ran X minutes ago, deleted N rows".
    // Returns null when no sweep has ever run for this org.
    app.get("/api/v1/settings/retention/last-run", async (request, reply) => {
      const row = await prisma.retentionSweepRun.findFirst({
        where: { orgId: request.org.id },
        orderBy: { startedAt: "desc" },
      });
      if (!row) return reply.send(null);
      return reply.send({
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
        durationMs: row.durationMs,
        repoChangeEventDeleted: row.repoChangeEventDeleted,
        trailEventDeleted: row.trailEventDeleted,
        sourceFetchAuditDeleted: row.sourceFetchAuditDeleted,
        matchDecisionLogDeleted: row.matchDecisionLogDeleted,
        errorMessage: row.errorMessage,
      });
    });

    // PUT /api/v1/settings/doc-sources/:id/evergreen — P2.9. Toggle the
    // per-doc evergreen flag. Org-scoped: a request can only flip its own
    // org's docs.
    app.put<{ Params: { id: string }; Body: { evergreen: boolean } }>(
      "/api/v1/settings/doc-sources/:id/evergreen",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const evergreen = z.boolean().parse(request.body?.evergreen);
        const ds = await prisma.docSource.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
          select: { id: true },
        });
        if (!ds) throw new NotFoundError("DocSource not found");
        await prisma.docSource.update({
          where: { id: ds.id },
          data: { evergreen },
        });
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "doc_source.evergreen.toggled",
          entityType: "doc_source",
          entityId: ds.id,
          metadata: { evergreen },
        });
        return reply.send({ id: ds.id, evergreen });
      },
    );

    // PUT /api/v1/settings/doc-sources/:id/allow-macro-strip — L1.
    // Toggle the per-doc macro-strip opt-in. When ON, the drafter may
    // rewrite a macro-bearing page (default behavior is to abstain).
    // The diff view warns the reviewer that N macros will disappear.
    // Org-scoped — same cross-org guard as evergreen.
    app.put<{ Params: { id: string }; Body: { allowMacroStrip: boolean } }>(
      "/api/v1/settings/doc-sources/:id/allow-macro-strip",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const allowMacroStrip = z.boolean().parse(request.body?.allowMacroStrip);
        const ds = await prisma.docSource.findFirst({
          where: { id: request.params.id, orgId: request.org.id },
          select: { id: true },
        });
        if (!ds) throw new NotFoundError("DocSource not found");
        await prisma.docSource.update({
          where: { id: ds.id },
          data: { allowMacroStrip },
        });
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "doc_source.macro_strip.toggled",
          entityType: "doc_source",
          entityId: ds.id,
          metadata: { allowMacroStrip },
        });
        return reply.send({ id: ds.id, allowMacroStrip });
      },
    );

    // POST /api/v1/sync — trigger manual full re-sync
    app.post("/api/v1/sync", { preHandler: requireRole("Approver") }, async (request, reply) => {
      // Duplicate guard — reject if an org-wide sync is already active
      const existing = await prisma.syncJob.findFirst({
        where: { orgId: request.org.id, scope: "org", status: SYNC_STATUS.ACTIVE },
      });
      if (existing) return reply.code(409).send({ error: "Sync already in progress" });

      const github = await prisma.gitHubConnection.findUnique({
        where: { orgId: request.org.id },
      });
      const confluence = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
      });

      const jobs: string[] = [];

      if (github) {
        const syncJob = await prisma.syncJob.create({
          data: { orgId: request.org.id, scope: "org" },
        });
        const enqueuePayload = {
          orgId: request.org.id,
          installationId: Number(github.installationId),
          syncJobId: syncJob.id,
        };
        validateIngestReposPayload(enqueuePayload);
        await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, {
          request,
          opts: {
            jobId: deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: request.org.id }),
          },
        });
        jobs.push("github_ingestion");
      }

      if (confluence) {
        await enqueue(confluenceQueue, JOBS.INGEST_CONFLUENCE, { orgId: request.org.id }, {
          request,
          opts: {
            jobId: deriveJobId({ jobName: JOBS.INGEST_CONFLUENCE, orgId: request.org.id }),
          },
        });
        jobs.push("confluence_ingestion");
      }

      if (!github && !confluence) {
        // Nothing connected — just re-score. Org-wide reSync with no
        // upstream trigger — synthesize an hourly-bucket triggerJobId so
        // rapid clicks within the same hour dedup but a fresh hour fires.
        const tickHour = Math.floor(Date.now() / 3_600_000);
        await enqueue(freshnessQueue, JOBS.COMPUTE_FRESHNESS, { orgId: request.org.id }, {
          request,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.COMPUTE_FRESHNESS,
              orgId: request.org.id,
              triggerJobId: `settings-reSync:${tickHour}`,
            }),
          },
        });
        jobs.push("freshness_computation");
      }

      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "sync.requested",
        metadata: { scope: "org", jobs },
      });

      return reply.code(202).send({ status: "sync_started", jobs });
    });
  });
}
