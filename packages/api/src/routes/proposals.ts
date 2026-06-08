import type { FastifyInstance } from "fastify";

import { z } from "zod";
import {
  NotFoundError,
  getValidToken,
  getPageContent,
  getPageMetadata,
  withEphemeralFetch,
  isFreshnessEligible,
  JOBS,
  enqueue,
  deriveJobId,
  stripTrailingSourcesFooters,
  applyAttributionFooter,
  type DocProviderName,
  type OrgMemberRole,
  type WriteProposalDraftToConfluencePayload,
} from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { config } from "../config.js";
import { llmQueue } from "../services/queue.service.js";
import { resolveClerkUsers } from "../services/clerkUsers.service.js";
import { recordAuditEvent } from "../lib/audit.js";
import { canApproveForService } from "../lib/championGuard.js";
import { resolveToggleForOrg } from "../lib/featureToggles.js";

import { prisma } from "../lib/prisma.js";

// E3 — `category` is a structured reject reason (`wrong-scope` /
// `low-confidence` / `out-of-date` / `other`). Kept open as `String?` in
// the schema so adding a new category later doesn't require a migration;
// Zod enforces the closed set at the API boundary so eval-rubric parsers
// (G1/G2) can rely on canonical values.
const DISMISS_CATEGORIES = ["wrong-scope", "low-confidence", "out-of-date", "other"] as const;
const dismissSchema = z.object({
  reason: z.string().min(1),
  category: z.enum(DISMISS_CATEGORIES).optional(),
});

// C1 — sentinel reason strings the route surfaces in `currentBodyError`.
// Trust note: we deliberately do NOT echo the upstream `err.message` in the
// response. `getValidToken`'s error path echoes Atlassian's OAuth response
// body, which could contain unexpected bytes; the sentinel keeps the API
// surface deterministic and operator-debuggable via server logs instead.
const PROVIDER_UNSUPPORTED = "provider-unsupported-for-current-body-fetch";
const CONFLUENCE_NOT_CONNECTED = "confluence-not-connected";
const CURRENT_BODY_FETCH_FAILED = "current-body-fetch-failed";
// B1 — `targetMeta` fetch sentinels. Same provider/connection rules as
// the body-fetch above; an additional sentinel for the fetch itself
// failing (network / Confluence 5xx). null targetMeta + a sentinel
// lets the frontend chip degrade gracefully ("Live state unavailable")
// without the worker losing its A2.b reactive backstop.
const TARGET_META_FETCH_FAILED = "target-meta-fetch-failed";

export async function proposalsRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/proposals — list proposals for the org. Extended in C1 to
    // surface F3 draft metadata fields. `draftBody` is NEVER on the list
    // payload (~100KB × N rows); fetch via GET /:id when needed.
    app.get<{ Querystring: { matchId?: string; status?: "open" | "dismissed" | "applied" | "applying" | "superseded"; assignedTo?: "me" } }>(
      "/api/v1/proposals",
      async (request, reply) => {
        const { matchId, status, assignedTo } = request.query;

        // B14 — `?assignedTo=me` filter. Originally Champion-only for
        // every role, but pilot feedback (2026-05-27): an org with no
        // Champions assigned saw an empty My queue for Owner + Approver,
        // even though there were open proposals waiting on them. Acting
        // roles (Owner / Approver) now get the org-wide open list on
        // this filter — My queue is their primary "what needs my
        // attention" surface. Viewer keeps the Champion-only semantic
        // (typically empty), since Viewer cannot act on rows anyway.
        // `isYours` (computed below) still flags Champion-owned rows so
        // an Owner who happens to be Champion of a service can still
        // visually pick out their own queue.
        let serviceNameFilter: string[] | undefined;
        if (assignedTo === "me") {
          const callerRole = request.membership?.role as OrgMemberRole | undefined;
          const actingRole = callerRole === "Owner" || callerRole === "Approver";
          if (!actingRole) {
            const championships = await prisma.champion.findMany({
              where: { orgId: request.org.id, clerkUserId: request.userId },
              select: { serviceName: true },
            });
            serviceNameFilter = championships.map((c) => c.serviceName);
            if (serviceNameFilter.length === 0) {
              // Short-circuit: Viewer without Championships → empty
              // list. Skips a pointless DB round-trip with an impossible
              // relation filter.
              return reply.send({ proposals: [] });
            }
          }
        }

        // S2.6 — resolve the requesting user's championships once so we
        // can stamp `isYours` on every row in the list. Skipped (empty
        // set) on the assignedTo=me path since the filter already ran
        // its own championship query above; reusing it saves a round
        // trip on the my-queue surface where every row is "yours" by
        // definition.
        const myChampionedServices =
          serviceNameFilter ??
          (request.userId
            ? (
                await prisma.champion.findMany({
                  where: { orgId: request.org.id, clerkUserId: request.userId },
                  select: { serviceName: true },
                })
              ).map((c) => c.serviceName)
            : []);
        const myChampionedSet = new Set(myChampionedServices);

        const proposals = await prisma.docUpdateProposal.findMany({
          where: {
            orgId: request.org.id,
            ...(matchId ? { matchId } : {}),
            status: status ?? "open",
            ...(serviceNameFilter
              ? {
                  match: {
                    service: { name: { in: serviceNameFilter } },
                  },
                }
              : {}),
          },
          orderBy: { createdAt: "desc" },
          omit: { draftBody: true },
          include: {
            docSource: { select: { id: true, title: true, url: true } },
            // S2.6 — join service.name so the API can compute isYours
            // server-side without a separate lookup on each row.
            match: {
              select: {
                id: true,
                status: true,
                repoId: true,
                specId: true,
                serviceId: true,
                service: { select: { name: true } },
              },
            },
          },
        });
        // B1 — resolve approver / dismisser display names so the
        // ProposalRow doesn't render raw `user_xxx`.
        const names = await resolveClerkUsers([
          ...proposals.map((p) => p.appliedByClerkUserId),
          ...proposals.map((p) => p.dismissedByClerkUserId),
        ]);
        const enriched = proposals.map((p) => ({
          ...p,
          appliedBy: p.appliedByClerkUserId
            ? {
                clerkUserId: p.appliedByClerkUserId,
                displayName:
                  names.get(p.appliedByClerkUserId)?.displayName ?? p.appliedByClerkUserId,
              }
            : null,
          dismissedBy: p.dismissedByClerkUserId
            ? {
                clerkUserId: p.dismissedByClerkUserId,
                displayName:
                  names.get(p.dismissedByClerkUserId)?.displayName ?? p.dismissedByClerkUserId,
              }
            : null,
          // S2.6 — true when the requesting user is Champion of the
          // matched service. False when there's no matched service or
          // no championship match. UI uses this to surface a "Yours"
          // badge across any view that mounts ProposalRow.
          isYours:
            p.match?.service?.name != null &&
            myChampionedSet.has(p.match.service.name),
        }));
        return reply.send({ proposals: enriched });
      },
    );

    // GET /api/v1/proposals/:id — detail view used by the diff renderer.
    // Returns the full proposal + `draftBody` (from DB) + `currentBody`
    // (fetched ephemerally from Confluence; never persisted by this route).
    //
    // Returns 404 (NOT 403) on cross-org access, matching the codebase
    // convention in matches.test.ts — avoids existence disclosure.
    app.get<{ Params: { id: string } }>(
      "/api/v1/proposals/:id",
      async (request, reply) => {
        const proposal = await prisma.docUpdateProposal.findUnique({
          where: { id: request.params.id },
          include: {
            docSource: {
              select: { id: true, title: true, url: true, provider: true, externalId: true },
            },
            match: {
              select: { id: true, status: true, repoId: true, specId: true, serviceId: true, score: true },
            },
          },
        });
        if (!proposal || proposal.orgId !== request.org.id) {
          throw new NotFoundError("Proposal not found");
        }

        let currentBody: string | null = null;
        let currentBodyError: string | null = null;
        // B1 — `targetMeta` for the live Confluence-state chip on the
        // detail panel. Only fetched for OPEN proposals (the state
        // where Approve matters); skipped otherwise to avoid wasted
        // calls + audit rows on applied/dismissed/superseded rows.
        type TargetMeta = {
          pageStatus: "current" | "archived" | "trashed";
          version: number;
          lastEditedAt: string | null;
          hasExistingDraft: boolean;
        };
        let targetMeta: TargetMeta | null = null;
        let targetMetaError: string | null = null;
        const shouldFetchTargetMeta = proposal.status === "open";

        if (proposal.docSource.provider !== "confluence") {
          currentBodyError = PROVIDER_UNSUPPORTED;
          if (shouldFetchTargetMeta) targetMetaError = PROVIDER_UNSUPPORTED;
        } else {
          const connection = await prisma.confluenceConnection.findUnique({
            where: { orgId: request.org.id },
            select: { id: true },
          });
          if (!connection) {
            currentBodyError = CONFLUENCE_NOT_CONNECTED;
            if (shouldFetchTargetMeta) targetMetaError = CONFLUENCE_NOT_CONNECTED;
          } else {
            // Both fetches go through `withEphemeralFetch` so each call
            // gets its own audit row. They're independent — Promise.all
            // parallelizes them so the detail-panel latency is bounded
            // by max(body, meta), not their sum.
            const bodyTask = (async () => {
              try {
                return await withEphemeralFetch(
                  {
                    orgId: request.org.id,
                    jobId: "api-proposal-detail",
                    jobName: "api-proposal-detail",
                    provider: "confluence",
                    resource: proposal.docSource.externalId,
                  },
                  async () => {
                    const { token, cloudId } = await getValidToken(request.org.id);
                    return getPageContent(cloudId, proposal.docSource.externalId, token);
                  },
                  (content) => content,
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                fastify.log.warn(
                  { orgId: request.org.id, proposalId: proposal.id, err: msg },
                  "GET /proposals/:id — currentBody fetch failed",
                );
                currentBodyError = CURRENT_BODY_FETCH_FAILED;
                return null;
              }
            })();
            const metaTask: Promise<TargetMeta | null> = shouldFetchTargetMeta
              ? (async () => {
                  try {
                    // `withEphemeralFetch` requires the fetcher to
                    // return a FetchableContent (string|Buffer|null).
                    // `getPageMetadata` returns a structured object —
                    // stringify it in the fetcher (the audit row's
                    // `bytes` then reflects the JSON payload size).
                    const json = await withEphemeralFetch(
                      {
                        orgId: request.org.id,
                        jobId: "api-proposal-detail-target-meta",
                        jobName: "api-proposal-detail-target-meta",
                        provider: "confluence",
                        resource: proposal.docSource.externalId,
                      },
                      async () => {
                        const { token, cloudId } = await getValidToken(request.org.id);
                        const meta = await getPageMetadata(
                          cloudId,
                          proposal.docSource.externalId,
                          token,
                        );
                        return JSON.stringify(meta);
                      },
                      (content) => content,
                    );
                    const parsed = JSON.parse(json) as
                      | {
                          ok: true;
                          pageStatus: "current" | "archived" | "trashed";
                          version: number;
                          lastEditedAt: string | null;
                          hasExistingDraft: boolean;
                        }
                      | { ok: false; status: number };
                    if (!parsed.ok) {
                      // Non-2xx from the page-fetch leg (404 etc).
                      // Treat as "Live state unavailable" — the
                      // worker's A2.b backstop will surface the precise
                      // reason on Approve.
                      targetMetaError = TARGET_META_FETCH_FAILED;
                      return null;
                    }
                    return {
                      pageStatus: parsed.pageStatus,
                      version: parsed.version,
                      lastEditedAt: parsed.lastEditedAt,
                      hasExistingDraft: parsed.hasExistingDraft,
                    };
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    fastify.log.warn(
                      { orgId: request.org.id, proposalId: proposal.id, err: msg },
                      "GET /proposals/:id — targetMeta fetch failed",
                    );
                    targetMetaError = TARGET_META_FETCH_FAILED;
                    return null;
                  }
                })()
              : Promise.resolve(null);

            const [bodyResult, metaResult] = await Promise.all([bodyTask, metaTask]);
            currentBody = bodyResult;
            targetMeta = metaResult;
          }
        }

        // Win #31 — defense-in-depth: legacy rows persisted BEFORE the
        // orchestrator started stripping the Sources footer still have
        // the line baked into draftBody. Strip on the way out so the
        // diff view never renders it, even for those rows. New rows
        // are already clean at persist time.
        const sanitizedDraftBody = proposal.draftBody
          ? stripTrailingSourcesFooters(proposal.draftBody)
          : proposal.draftBody;
        const sanitizedCurrentBody = currentBody
          ? stripTrailingSourcesFooters(currentBody)
          : currentBody;
        // B1 — same attribution enrichment as the list response.
        const detailNames = await resolveClerkUsers([
          proposal.appliedByClerkUserId,
          proposal.dismissedByClerkUserId,
        ]);
        const appliedBy = proposal.appliedByClerkUserId
          ? {
              clerkUserId: proposal.appliedByClerkUserId,
              displayName:
                detailNames.get(proposal.appliedByClerkUserId)?.displayName ??
                proposal.appliedByClerkUserId,
            }
          : null;
        const dismissedBy = proposal.dismissedByClerkUserId
          ? {
              clerkUserId: proposal.dismissedByClerkUserId,
              displayName:
                detailNames.get(proposal.dismissedByClerkUserId)?.displayName ??
                proposal.dismissedByClerkUserId,
            }
          : null;
        return reply.send({
          proposal: { ...proposal, draftBody: sanitizedDraftBody, appliedBy, dismissedBy },
          draftBody: sanitizedDraftBody,
          currentBody: sanitizedCurrentBody,
          currentBodyError,
          targetMeta,
          targetMetaError,
        });
      },
    );

    // POST /api/v1/proposals/:id/approve — F3a behavior.
    //
    // Flips an open + drafted proposal to `applying` and returns 202. We do
    // NOT enqueue the Confluence write-back yet — F2 wires that behind the
    // ENABLE_CONFLUENCE_DRAFT_WRITEBACK env flag once the eval gate clears.
    //
    // Validation order — fail fastest, leak least:
    //   404  → proposal not found OR cross-org (existence-disclosure guard)
    //   400  → draftBody is null (drafter abstained or hasn't run yet)
    //   400  → match status not freshness-eligible
    //   403  → org has docBodyToLLM=false (consent not granted)
    //   409  → atomic flip failed (concurrent approve / status moved off `open`)
    //   202  → flipped to `applying`
    //
    // Trust verify: the flip uses `updateMany { where: { id, status: "open" } }`
    // so a concurrent click can't double-apply — only one writer sees count=1.
    app.post<{ Params: { id: string } }>(
      "/api/v1/proposals/:id/approve",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const proposal = await prisma.docUpdateProposal.findUnique({
          where: { id: request.params.id },
          include: {
            // Phase 4 — load service.name so the Champion guard can
            // resolve "Champion-of-this-service". Service may be null
            // (matches against pure repo without a service node).
            match: {
              select: {
                status: true,
                service: { select: { name: true } },
              },
            },
            // ADR-001 / Phase 3 — load the docSource's provider so we can
            // pick the right footer renderer. Provider-agnostic from here.
            docSource: { select: { provider: true } },
          },
        });
        if (!proposal || proposal.orgId !== request.org.id) {
          throw new NotFoundError("Proposal not found");
        }
        if (proposal.draftBody === null) {
          return reply.code(400).send({
            error: "NO_DRAFT_BODY",
            message: "Proposal has no drafted body to apply.",
          });
        }
        if (!isFreshnessEligible(proposal.match.status)) {
          return reply.code(400).send({
            error: "MATCH_NOT_FRESHNESS_ELIGIBLE",
            message: "The underlying match is not freshness-eligible.",
          });
        }
        const settings = await prisma.organizationSettings.findUnique({
          where: { orgId: request.org.id },
          select: { docBodyToLLM: true },
        });
        if (!settings?.docBodyToLLM) {
          return reply.code(403).send({
            error: "CONSENT_REQUIRED",
            message: "docBodyToLLM consent is required to apply AI-drafted updates.",
          });
        }

        // Phase 4 / ADR-002 — Champion enforceable check. Owner overrides;
        // otherwise the user must be a Champion of this service (when one
        // exists). No Champion → any Approver+ may approve.
        const championCheck = await canApproveForService({
          orgId: request.org.id,
          userId: request.userId ?? null,
          role: request.membership.role as OrgMemberRole,
          serviceName: proposal.match.service?.name ?? null,
        });
        if (!championCheck.allowed) {
          return reply.code(403).send({
            error: championCheck.reason,
            message: `Only the Champion of this service or an Owner can approve.`,
            championUserIds: championCheck.championUserIds,
          });
        }

        // Atomic flip with B12 optimistic locking.
        // Two guards working together:
        //   1. `status: "open"` — protects against approving a non-open row
        //   2. `version: <observed>` — protects against the narrow race
        //      window where two concurrent reads both see status=open and
        //      both attempt the flip. Whichever UPDATE lands first bumps
        //      the version; the second one's where-clause no longer matches
        //      and `count === 0` triggers our 409 path.
        // A5 — capture approver identity at flip time so the proposal card
        // can render "Approved by <X>" regardless of whether the background
        // writeback has landed yet. Null-guard for system/service token paths.
        if (!request.userId) {
          fastify.log.warn(
            { proposalId: proposal.id },
            "approve.no_user_id — proceeding without attribution",
          );
        }

        // ADR-001 / Phase 3 — apply attribution footer to draftBody BEFORE
        // the writeback so the published page carries provider-agnostic
        // "Approved by <X>" attribution. Provider name comes from the
        // proposal's docSource; the renderer translates the same
        // AttributionFooter struct into XHTML / Markdown / native syntax.
        // Cast the Prisma enum to our shared DocProviderName — both share
        // the same string set (confluence / notion / gitbook / gdocs).
        const providerName = proposal.docSource.provider as unknown as DocProviderName;
        let footedDraftBody = proposal.draftBody;
        if (request.userId && proposal.draftBody) {
          const names = await resolveClerkUsers([request.userId]);
          const approverDisplayName =
            names.get(request.userId)?.displayName ?? request.userId;
          footedDraftBody = applyAttributionFooter(providerName, proposal.draftBody, {
            approverDisplayName,
            approverClerkUserId: request.userId,
            approvedAt: new Date(),
            antatlasProposalUrl: `${config.FRONTEND_URL}/proposals/${proposal.id}`,
          });
        }

        const flip = await prisma.docUpdateProposal.updateMany({
          where: { id: proposal.id, status: "open", version: proposal.version },
          data: {
            status: "applying",
            applyingAt: new Date(),
            appliedByClerkUserId: request.userId ?? null,
            version: { increment: 1 },
            // The worker write-job picks up draftBody verbatim and pushes
            // it to the provider — we want the footer in there.
            draftBody: footedDraftBody,
          },
        });
        if (flip.count === 0) {
          return reply.code(409).send({
            error: "STATUS_CONFLICT",
            message: "Proposal is no longer in open state (concurrent action?).",
          });
        }

        // F2 — when the toggle is on, enqueue the actual write-back.
        // Otherwise the row sits in `applying` until the stuck-applying
        // reaper (B4) sweeps it back to `open` after 10 minutes. That's
        // the F3a → F3b gating boundary: ops flips the toggle per G2 runbook.
        // ADR-004 — read via the toggle resolver instead of `config.*`.
        const writebackEnabled = await resolveToggleForOrg(
          prisma,
          request.org.id,
          "CONFLUENCE_DRAFT_WRITEBACK",
        );
        if (writebackEnabled) {
          try {
            await enqueue(
              llmQueue,
              JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE,
              {
                orgId: request.org.id,
                proposalId: proposal.id,
              } satisfies WriteProposalDraftToConfluencePayload,
              {
                request,
                opts: {
                  jobId: deriveJobId({
                    jobName: JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE,
                    orgId: request.org.id,
                    proposalId: proposal.id,
                  }),
                },
              },
            );
          } catch (err) {
            // Enqueue failure: roll the flip back so the UI doesn't show
            // a stuck spinner. The reaper would catch it eventually, but
            // surfacing it immediately is the kinder UX.
            fastify.log.error(
              { err, proposalId: proposal.id },
              "approve: failed to enqueue writeback — rolling back applying flip",
            );
            // Clear the approver attribution on rollback — the proposal
            // never actually landed in Confluence, so leaving
            // appliedByClerkUserId populated would be misleading for any
            // surface that reads it on `status="open"` rows. Worker-side
            // rollback paths (write-fail / reaper) still need a parallel
            // fix; tracked in plan.
            // B12 — bump version on rollback too; every write moves the
            // optimistic-lock counter forward, even when the net effect
            // is a status revert.
            await prisma.docUpdateProposal.updateMany({
              where: { id: proposal.id, status: "applying" },
              data: {
                status: "open",
                applyingAt: null,
                appliedByClerkUserId: null,
                applyError: "enqueue-failed",
                version: { increment: 1 },
              },
            });
            return reply.code(503).send({
              error: "ENQUEUE_FAILED",
              message: "Failed to schedule the Confluence write-back. Try again shortly.",
            });
          }
        }

        // B7 — audit approve. proposal.approved fires at the open→applying
        // flip regardless of whether the worker writeback eventually
        // succeeds. proposal.apply.failed / proposal.applied complete the
        // lifecycle in the worker (B3 + future).
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "proposal.approved",
          entityType: "proposal",
          entityId: proposal.id,
          metadata: { matchId: proposal.matchId, docSourceId: proposal.docSourceId },
        });

        // ATL-049 — explicit action log alongside the audit row.
        request.log.info(
          {
            action: "proposal.approve",
            orgId: request.org.id,
            proposalId: proposal.id,
            writebackEnabled,
          },
          "Proposal approved",
        );

        return reply.code(202).send({
          applying: true,
          writebackEnabled,
        });
      },
    );

    // POST /api/v1/proposals/:id/dismiss — close a proposal with a reason.
    app.post<{ Params: { id: string }; Body: { reason: string } }>(
      "/api/v1/proposals/:id/dismiss",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const body = dismissSchema.parse(request.body ?? {});
        const proposal = await prisma.docUpdateProposal.findUnique({
          where: { id: request.params.id },
          include: {
            // Phase 4 — load service.name for Champion guard.
            match: { select: { service: { select: { name: true } } } },
          },
        });
        if (!proposal || proposal.orgId !== request.org.id) {
          throw new NotFoundError("Proposal not found");
        }

        // Phase 4 — same Champion guard applies to dismiss (it's a
        // service-ownership decision: rejecting a doc-update suggestion
        // is just as scope-sensitive as approving one).
        const championCheck = await canApproveForService({
          orgId: request.org.id,
          userId: request.userId ?? null,
          role: request.membership.role as OrgMemberRole,
          serviceName: proposal.match.service?.name ?? null,
        });
        if (!championCheck.allowed) {
          return reply.code(403).send({
            error: championCheck.reason,
            message: `Only the Champion of this service or an Owner can dismiss.`,
            championUserIds: championCheck.championUserIds,
          });
        }
        // A5 — capture dismisser identity + timestamp so the proposal
        // card can render "Dismissed by <X> — <Y>".
        const updated = await prisma.docUpdateProposal.update({
          where: { id: proposal.id },
          data: {
            status: "dismissed",
            dismissedReason: body.reason,
            dismissedByClerkUserId: request.userId,
            dismissedAt: new Date(),
            ...(body.category ? { dismissedCategory: body.category } : {}),
          },
        });
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "proposal.dismissed",
          entityType: "proposal",
          entityId: proposal.id,
          metadata: { category: body.category ?? null, matchId: proposal.matchId },
        });

        // ATL-049 — explicit action log alongside the audit row.
        request.log.info(
          {
            action: "proposal.dismiss",
            orgId: request.org.id,
            proposalId: proposal.id,
            category: body.category ?? null,
          },
          "Proposal dismissed",
        );

        return reply.send(updated);
      },
    );

    // Win #20 — POST /api/v1/proposals/:id/retry-draft
    //
    // Manually re-enqueue the drafter for a proposal whose draft state
    // is stuck or unwanted. Lifts the logic from the operator script
    // `enqueue-drafter-retry.ts` to an org-scoped API endpoint that the
    // UI's "Retry" button (Win #19) calls when the drafter appears stalled.
    //
    // Resets the proposal's draft fields (draftBody, draftedAt, etc.) to
    // null and enqueues a fresh GENERATE_DOC_UPDATE_DRAFT job. Drafter is
    // idempotent on absent draftBody — safe to call repeatedly.
    //
    // Audit trail: every retry produces a new DrafterRunLog row (Win #14e)
    // so abstain-rate analytics correctly attribute retried runs.
    app.post<{ Params: { id: string } }>(
      "/api/v1/proposals/:id/retry-draft",
      { preHandler: requireRole("Approver") },
      async (request, reply) => {
        const proposal = await prisma.docUpdateProposal.findUnique({
          where: { id: request.params.id },
          select: { id: true, orgId: true },
        });
        if (!proposal || proposal.orgId !== request.org.id) {
          throw new NotFoundError("Proposal not found");
        }
        await prisma.docUpdateProposal.update({
          where: { id: proposal.id },
          data: {
            draftBody: null,
            draftBodyHash: null,
            draftedAt: null,
            draftError: null,
            draftEventIds: [],
            draftSignalIds: [],
            draftModel: null,
            draftAutoRepairs: null as never,
          },
        });
        await enqueue(
          llmQueue,
          JOBS.GENERATE_DOC_UPDATE_DRAFT,
          { orgId: proposal.orgId, proposalId: proposal.id },
          {
            request,
            opts: {
              jobId: deriveJobId({
                jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
                orgId: proposal.orgId,
                proposalId: proposal.id,
              }),
            },
          },
        );
        await recordAuditEvent({
          prisma,
          orgId: request.org.id,
          userId: request.userId ?? null,
          action: "proposal.draft.retried",
          entityType: "proposal",
          entityId: request.params.id,
        });

        return reply.code(202).send({ status: "retry_enqueued" });
      },
    );

    // Win #14e — GET /api/v1/diagnostics/drafter-outcomes?since=7d
    //
    // Returns the abstain-rate distribution over the last `since` window
    // (default 7d, max 30d). Groups DrafterRunLog rows by outcome +
    // abstainReason, surfacing the rate per category. Used by operators
    // and the eval pipeline to decide whether to add more auto-repair
    // patterns or whether the current pipeline is stable enough.
    const SINCE_PATTERN = /^(\d+)([hd])$/;
    app.get<{ Querystring: { since?: string } }>(
      "/api/v1/diagnostics/drafter-outcomes",
      async (request, reply) => {
        const sinceRaw = request.query.since ?? "7d";
        const m = SINCE_PATTERN.exec(sinceRaw);
        if (m === null) {
          return reply.code(400).send({ error: "since must match /^\\d+[hd]$/ (e.g. '7d', '24h')" });
        }
        const n = parseInt(m[1]!, 10);
        const unit = m[2]!;
        const hours = unit === "h" ? n : n * 24;
        if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) {
          return reply.code(400).send({ error: "since must be in (0, 30d]" });
        }
        const cutoff = new Date(Date.now() - hours * 3600_000);
        const rows = await prisma.drafterRunLog.findMany({
          where: { orgId: request.org.id, createdAt: { gte: cutoff } },
          select: {
            outcome: true,
            abstainReason: true,
            route: true,
            model: true,
            elapsedMs: true,
            inputBytes: true,
            outputBytes: true,
            // A1 — prompt-cache telemetry. Null on legacy rows + on calls
            // where the model didn't report (drafter-fast on Haiku is
            // expected to skip — below its 2048-token cache floor).
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
          },
        });
        const total = rows.length;
        const drafted = rows.filter((r) => r.outcome === "drafted").length;
        const abstained = total - drafted;
        const abstainByReason: Record<string, number> = {};
        for (const r of rows) {
          if (r.outcome === "abstained" && r.abstainReason !== null) {
            abstainByReason[r.abstainReason] = (abstainByReason[r.abstainReason] ?? 0) + 1;
          }
        }
        const byRoute: Record<string, { drafted: number; abstained: number }> = {};
        for (const r of rows) {
          const bucket = byRoute[r.route] ?? { drafted: 0, abstained: 0 };
          if (r.outcome === "drafted") bucket.drafted += 1;
          else bucket.abstained += 1;
          byRoute[r.route] = bucket;
        }
        const elapsedSorted = rows.map((r) => r.elapsedMs).sort((a, b) => a - b);
        const p50 = elapsedSorted[Math.floor(elapsedSorted.length / 2)] ?? null;
        const p95 = elapsedSorted[Math.floor(elapsedSorted.length * 0.95)] ?? null;
        // A1 — cache-hit rate. Computed only over rows where the model
        // reported usage; rows with all-null cache fields are excluded
        // from BOTH numerator and denominator (avoids deflating the rate
        // on legacy rows + Haiku runs that can't cache). Numerator is
        // cacheRead; denominator is cacheRead + cacheCreation + uncached
        // input tokens (= inputBytes-derived estimate? no — use the
        // reported cache totals only, and require both fields non-null
        // to count). Null when the window has no reporting rows.
        let cacheReadSum = 0;
        let cacheCreationSum = 0;
        let cacheReportingRows = 0;
        for (const r of rows) {
          if (
            r.cacheReadInputTokens !== null ||
            r.cacheCreationInputTokens !== null
          ) {
            cacheReadSum += r.cacheReadInputTokens ?? 0;
            cacheCreationSum += r.cacheCreationInputTokens ?? 0;
            cacheReportingRows += 1;
          }
        }
        const cacheTotalCacheable = cacheReadSum + cacheCreationSum;
        const cacheHitRate =
          cacheTotalCacheable > 0 ? cacheReadSum / cacheTotalCacheable : null;
        return reply.send({
          since: sinceRaw,
          windowHours: hours,
          total,
          drafted,
          abstained,
          abstainRate: total === 0 ? null : abstained / total,
          abstainByReason,
          byRoute,
          elapsedMs: { p50, p95 },
          // A1 — prompt-cache observability. `cacheReportingRows` is the
          // denominator-eligible count so operators can see how much
          // signal `cacheHitRate` is computed from. `null` rate means
          // no row in window reported cache usage.
          cacheHitRate,
          cacheReadInputTokens: cacheReadSum,
          cacheCreationInputTokens: cacheCreationSum,
          cacheReportingRows,
        });
      },
    );
  });
}
