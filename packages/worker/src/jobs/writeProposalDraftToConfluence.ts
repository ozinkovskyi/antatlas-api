// F3 (F1) — write a drafted proposal body back to Confluence as a draft
// revision. Enqueued by POST /api/v1/proposals/:id/approve when
// ENABLE_CONFLUENCE_DRAFT_WRITEBACK=true (F2 wires the env-flag check on
// the API side; this worker assumes "if it's enqueued, write it").
//
// Outcomes:
//   200  → status="applied"   + confluenceDraftLink set
//   404  → status="superseded"+ applyError="target-deleted"
//   409  → refetch version + retry once; second 409 → status="open" +
//           applyError="version-conflict"
//   401/403 → status="open" + applyError="auth-failed"
//   429  → status="open" + applyError="rate-limited"
//   400/422 → status="open" + applyError="validation-failed:{status}"
//             + applyErrorDetail = response body (≤8KB). Client-error
//             from a malformed draft — retrying won't help, the body
//             needs to be regenerated.
//   Confluence page state ≠ "current" → status="open" + applyError=
//             "target-state-blocked:{draft|archived|trashed}" +
//             applyErrorDetail = deep-link to existing page. Detected
//             BEFORE the PUT so we never mutate Confluence state when
//             the user has work-in-progress or the page is archived.
//   5xx  → throw, BullMQ retries
//
// Trust invariants enforced here:
//   • Audit row written for EVERY attempt (success + every error branch),
//     with provider="confluence_write". Metadata only — never body bytes.
//   • Bail if proposal.status !== "applying". The atomic flip happens at
//     the API; this worker is idempotent against retries.
//   • Never strip macros — the drafter abstained on macro-bearing pages.
//     If the current body has a macro we somehow missed, the PUT will go
//     through (we don't re-validate here); the validator at B1 is the
//     only place that should reject macros.
//
// SOLID DI: every external dep is a parameter on the context. The
// production runner wires real impls; tests pass fakes (see
// writeProposalDraftToConfluence.test.ts).

import type { Prisma, PrismaClient } from "@prisma/client";
import { stripTrailingSourcesFooters } from "./proposalDrafterUtils.js";

// ──────────────────────────────────────────────────────────────────────
// Public types
// ──────────────────────────────────────────────────────────────────────

export interface ConfluenceWriter {
  getValidToken(orgId: string): Promise<{ token: string; cloudId: string; siteUrl: string }>;
  getCurrentPageVersion(
    cloudId: string,
    pageId: string,
    token: string,
  ): Promise<
    | { ok: true; version: number; title: string; pageStatus: "current" | "archived" | "trashed" }
    | { ok: false; status: number }
  >;
  // A2.b — probe for an existing draft revision on a published page.
  // v2's "DRAFT pages" error fires when a draft revision sits on top of
  // the page even though `pageStatus="current"`. Detected via
  // `GET /pages/{id}?status=draft` (200 = exists, 404 = absent).
  getExistingDraftRevision(
    cloudId: string,
    pageId: string,
    token: string,
  ): Promise<{ exists: boolean }>;
  updatePage(
    cloudId: string,
    pageId: string,
    title: string,
    bodyHtml: string,
    versionNumber: number,
    token: string,
    options?: { versionMessage?: string; throwOnError?: boolean },
  ): Promise<{
    ok: boolean;
    status: number;
    body: { id: string; title: string; _links: { webui: string } } | null;
    errorBody: string | null;
  }>;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface WriteProposalDraftContext {
  prisma: PrismaClient | Prisma.TransactionClient;
  confluence: ConfluenceWriter;
  now: () => Date;
  logger: Logger;
  /**
   * Fire a targeted COMPUTE_FRESHNESS job. Called after a successful write
   * back to Confluence so the dashboard's freshness state for the just-
   * published page flips to Fresh within seconds, instead of waiting for
   * the next full Confluence ingest to pull the new `version.when`.
   *
   * Best-effort: the writeback already committed (Confluence has the new
   * revision); a failure to enqueue is logged but never propagates.
   */
  enqueueComputeFreshness: (payload: { orgId: string; pageIds: string[] }) => Promise<void>;
}

export type WriteProposalDraftOutcome =
  | { kind: "applied"; proposalId: string; confluenceDraftLink: string }
  | { kind: "superseded"; proposalId: string; reason: "target-deleted" }
  | {
      kind: "open";
      proposalId: string;
      reason:
        | "version-conflict"
        | "auth-failed"
        | "rate-limited"
        | "publish-did-not-advance"
        | "verify-failed"
        | `validation-failed:${number}`
        | `target-state-blocked:${"draft" | "archived" | "trashed"}`;
    }
  | { kind: "noop-not-applying"; proposalId: string; observedStatus: string }
  | { kind: "noop-not-found"; proposalId: string }
  | { kind: "noop-no-connection"; proposalId: string }
  | { kind: "noop-no-draft"; proposalId: string };

// Bubble up via throw so BullMQ retries (5xx and unhandled network errors).
export class WriteProposalDraftRetryable extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "WriteProposalDraftRetryable";
  }
}

// ──────────────────────────────────────────────────────────────────────
// Orchestrator
// ──────────────────────────────────────────────────────────────────────

export async function writeProposalDraftToConfluence(
  ctx: WriteProposalDraftContext,
  proposalId: string,
): Promise<WriteProposalDraftOutcome> {
  const start = Date.now();

  // 1. Load proposal + docSource + match + connection.
  const proposal = await ctx.prisma.docUpdateProposal.findUnique({
    where: { id: proposalId },
    include: {
      docSource: { select: { id: true, externalId: true, provider: true, title: true } },
    },
  });
  if (!proposal) {
    ctx.logger.warn({ proposalId }, "writeback: proposal not found");
    return { kind: "noop-not-found", proposalId };
  }

  // 2. Idempotency check: only act on `applying`. A retried BullMQ job for
  //    a proposal we already moved off `applying` is a no-op.
  if (proposal.status !== "applying") {
    ctx.logger.info(
      { proposalId, observedStatus: proposal.status },
      "writeback: proposal not in applying state — no-op",
    );
    return { kind: "noop-not-applying", proposalId, observedStatus: proposal.status };
  }

  // 3. We require an actual draft body to write. If the drafter abstained
  //    after the API approval (race), reset and bail.
  if (!proposal.draftBody) {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "no-draft-body" },
    });
    ctx.logger.warn({ proposalId }, "writeback: applying row has no draftBody — reset to open");
    return { kind: "noop-no-draft", proposalId };
  }

  // 4. Only confluence is supported as a write target right now.
  if (proposal.docSource.provider !== "confluence") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "unsupported-provider" },
    });
    ctx.logger.warn(
      { proposalId, provider: proposal.docSource.provider },
      "writeback: non-confluence provider — reset to open",
    );
    return { kind: "noop-no-connection", proposalId };
  }

  // 5. Resolve fresh token + cloudId. If the connection is missing,
  //    getValidToken throws — surface as auth-failed so the UI shows Retry.
  let auth: { token: string; cloudId: string; siteUrl: string };
  try {
    auth = await ctx.confluence.getValidToken(proposal.orgId);
  } catch (err) {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "auth-failed" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { kind: "open", proposalId, reason: "auth-failed" };
  }

  // 6. Attempt the write. 409 gets a single refetch+retry; everything else
  //    branches by HTTP status.
  //
  // Win #28 — strip the trailing `Sources: events=[…], signals=[…]`
  // footer(s) before publishing. The footer is internal traceability
  // (kept on DocUpdateProposal.draftBody for the diff view + audit),
  // not user-visible content. Without this strip, every Approve cycle
  // accumulated another Sources line in the published page (next
  // drafter fetch sees them, Claude preserves them in patches, …).
  // Belt-and-suspenders with the orchestrator's pre-Claude strip.
  const versionMessage = `Suggested by AntAtlas (proposal ${proposalId})`;
  const publishBody = stripTrailingSourcesFooters(proposal.draftBody);
  const writeResult = await attemptWrite({
    confluence: ctx.confluence,
    auth,
    pageId: proposal.docSource.externalId,
    bodyHtml: publishBody,
    versionMessage,
    allowRetryOnConflict: true,
  });

  // 7. Branch on outcome.
  if (writeResult.kind === "ok") {
    // 2026-05-21 — post-publish version-advance verification.
    //
    // Confluence's HTTP 200 on the PUT does NOT guarantee that the
    // published page actually advanced. Observed failure modes:
    //   1. Worker process holding stale `updatePage` code that sends
    //      `status: "draft"` → Confluence stores a draft revision on
    //      top of the published page, version.when is unchanged.
    //   2. An existing draft revision routes our `status: "current"`
    //      PUT to the draft anyway (Confluence's documented behavior).
    //   3. Future Confluence regressions where the API silently
    //      downgrades a publish for compliance / page-state / etc.
    //
    // Single GET right after the PUT and compare versions. Cost is one
    // round-trip (~50ms). Without this, the prior bug class can recur
    // any time the writeback path drifts from "status: current" or any
    // time Confluence routes elsewhere.
    const verification = await ctx.confluence.getCurrentPageVersion(
      auth.cloudId,
      proposal.docSource.externalId,
      auth.token,
    );
    const advanced =
      verification.ok && verification.version > writeResult.versionBeforePut;
    if (!advanced) {
      const reason = verification.ok
        ? `publish-did-not-advance:from-${writeResult.versionBeforePut}-to-${verification.version}`
        : `verify-failed:${verification.status}`;
      await ctx.prisma.docUpdateProposal.update({
        where: { id: proposalId },
        data: {
          status: "open",
          applyingAt: null,
          appliedByClerkUserId: null,
          applyError: verification.ok ? "publish-did-not-advance" : "verify-failed",
          applyErrorDetail:
            "Confluence accepted the request but the published version did not advance — likely a draft revision was created instead of publishing live. Open the page in Confluence and resolve any existing draft, then try Approve again.",
        },
      });
      await writeAuditRow(ctx, {
        orgId: proposal.orgId,
        proposalId,
        resource: proposal.docSource.externalId,
        bytes: proposal.draftBody.length,
        durationMs: Date.now() - start,
        result: "error",
        errorMessage: reason,
      });
      ctx.logger.error(
        {
          proposalId,
          versionBeforePut: writeResult.versionBeforePut,
          versionAfterPut: verification.ok ? verification.version : null,
          verifyStatus: verification.ok ? null : verification.status,
        },
        "writeback.publish-did-not-advance",
      );
      return {
        kind: "open",
        proposalId,
        reason: verification.ok ? "publish-did-not-advance" : "verify-failed",
      };
    }

    const webuiPath = writeResult.response.body?._links.webui ?? "";
    const link = webuiPath ? `${auth.siteUrl}/wiki${webuiPath}` : "";
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: {
        status: "applied",
        appliedAt: ctx.now(),
        confluenceDraftLink: link,
        applyError: null,
      },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "ok",
      errorMessage: null,
    });
    ctx.logger.info(
      { proposalId, status: writeResult.response.status, link },
      "writeback.applied",
    );

    // After-publish freshness recompute. Without this the dashboard
    // row sits at Critical/Stale until the next full Confluence ingest
    // catches the new revision timestamp — for a real org that's hours.
    // Mirrors POST /api/v1/freshness/pages/:id/mark-updated (the manual
    // equivalent of this flow).
    //
    // Best-effort: a failure here logs but does NOT throw. The write to
    // Confluence already succeeded; flipping the proposal back to
    // `applying` over a local-bookkeeping glitch would be worse than
    // a temporarily-stale dashboard.
    try {
      const page = await ctx.prisma.confluencePage.findFirst({
        where: { docSourceId: proposal.docSource.id },
        select: { id: true },
      });
      if (page) {
        await ctx.prisma.confluencePage.update({
          where: { id: page.id },
          data: { lastUpdatedAt: ctx.now() },
        });
        await ctx.enqueueComputeFreshness({
          orgId: proposal.orgId,
          pageIds: [page.id],
        });
        ctx.logger.info(
          { proposalId, pageId: page.id },
          "writeback.recompute-enqueued",
        );
      } else {
        ctx.logger.warn(
          { proposalId, docSourceId: proposal.docSource.id },
          "writeback.post-publish: no ConfluencePage linked to docSource — skipping recompute",
        );
      }
    } catch (err) {
      ctx.logger.error(
        { proposalId, err: err instanceof Error ? err.message : String(err) },
        "writeback.post-publish: failed to bump lastUpdatedAt / enqueue recompute (apply itself succeeded)",
      );
    }

    return { kind: "applied", proposalId, confluenceDraftLink: link };
  }

  if (writeResult.kind === "deleted") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "superseded", applyingAt: null, applyError: "target-deleted" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: "target-deleted",
      errorBody: writeResult.errorBody,
    });
    ctx.logger.warn({ proposalId }, "writeback.target-deleted");
    return { kind: "superseded", proposalId, reason: "target-deleted" };
  }

  if (writeResult.kind === "auth-failed") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "auth-failed" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: `auth-failed:${writeResult.status}`,
      errorBody: writeResult.errorBody,
    });
    return { kind: "open", proposalId, reason: "auth-failed" };
  }

  if (writeResult.kind === "rate-limited") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "rate-limited" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: "rate-limited",
      errorBody: writeResult.errorBody,
    });
    return { kind: "open", proposalId, reason: "rate-limited" };
  }

  if (writeResult.kind === "version-conflict") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, appliedByClerkUserId: null, applyError: "version-conflict" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: "version-conflict",
      errorBody: writeResult.errorBody,
    });
    return { kind: "open", proposalId, reason: "version-conflict" };
  }

  // 400/422 — client-error: malformed draft body. Persist the response body
  // to applyErrorDetail (≤8KB) so the reviewer can see WHAT Confluence
  // rejected, and flip the row back to "open" so the stuck-applying reaper
  // doesn't have to sweep it. Don't throw — retrying with the same body is
  // guaranteed to fail.
  if (writeResult.kind === "client-error") {
    const detail = writeResult.errorBody?.slice(0, 8000) ?? null;
    const applyError = `validation-failed:${writeResult.status}` as const;
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: {
        status: "open",
        applyingAt: null,
        appliedByClerkUserId: null,
        applyError,
        applyErrorDetail: detail,
      },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: applyError,
      errorBody: detail,
    });
    ctx.logger.warn(
      { proposalId, status: writeResult.status, bodyPreview: detail?.slice(0, 200) ?? null },
      "writeback.client-error",
    );
    return { kind: "open", proposalId, reason: applyError };
  }

  // A2 — target-state-blocked: the Confluence page isn't in `current`
  // state (already a draft, or archived, or trashed). Detected BEFORE
  // the PUT. Flip the row to `open` and stash a deep-link to the page
  // in applyErrorDetail so the reviewer can resolve upstream and retry.
  if (writeResult.kind === "target-state-blocked") {
    const applyError = `target-state-blocked:${writeResult.confluenceStatus}` as const;
    // Confluence v2 doesn't expose a clean "draft URL" field in the
    // page-fetch response — use the canonical pages-view URL. Customers
    // routinely click these; if Confluence has redirected the page,
    // their own router resolves to the right place.
    const detail = `${auth.siteUrl}/wiki/pages/viewpage.action?pageId=${proposal.docSource.externalId}`;
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: {
        status: "open",
        applyingAt: null,
        appliedByClerkUserId: null,
        applyError,
        applyErrorDetail: detail,
      },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: applyError,
      errorBody: null,
    });
    ctx.logger.warn(
      { proposalId, confluenceStatus: writeResult.confluenceStatus, link: detail },
      "writeback.target-state-blocked",
    );
    return { kind: "open", proposalId, reason: applyError };
  }

  // 5xx (server error) — throw so BullMQ retries. Audit the attempt first.
  await writeAuditRow(ctx, {
    orgId: proposal.orgId,
    proposalId,
    resource: proposal.docSource.externalId,
    bytes: proposal.draftBody.length,
    durationMs: Date.now() - start,
    result: "error",
    errorMessage: `server-error:${writeResult.status}`,
    errorBody: writeResult.errorBody,
  });
  throw new WriteProposalDraftRetryable(
    `Confluence write returned ${writeResult.status} — retrying via BullMQ`,
  );
}

// ──────────────────────────────────────────────────────────────────────
// Internals
// ──────────────────────────────────────────────────────────────────────

type AttemptOutcome =
  | {
      kind: "ok";
      response: { status: number; body: { id: string; title: string; _links: { webui: string } } | null };
      // 2026-05-21 — captured for the post-publish version-advance
      // verification. The published page's `version.number` BEFORE the
      // PUT — the writeback should observe this advance to N+1 after a
      // successful publish. If not, Confluence accepted the PUT but
      // didn't actually publish (e.g. worker writing drafts on stale
      // code, Confluence quietly routing to a draft, etc.).
      versionBeforePut: number;
    }
  | { kind: "deleted"; status: number; errorBody: string | null }
  | { kind: "version-conflict"; status: number; errorBody: string | null }
  | { kind: "auth-failed"; status: number; errorBody: string | null }
  | { kind: "rate-limited"; status: number; errorBody: string | null }
  | { kind: "client-error"; status: number; errorBody: string | null }
  | { kind: "server-error"; status: number; errorBody: string | null }
  | {
      kind: "target-state-blocked";
      confluenceStatus: "draft" | "archived" | "trashed";
    };

async function attemptWrite(params: {
  confluence: ConfluenceWriter;
  auth: { token: string; cloudId: string; siteUrl: string };
  pageId: string;
  bodyHtml: string;
  versionMessage: string;
  allowRetryOnConflict: boolean;
}): Promise<AttemptOutcome> {
  const { confluence, auth, pageId, bodyHtml, versionMessage, allowRetryOnConflict } = params;

  // Read current version. 404 here means the page is gone → superseded.
  // `getCurrentPageVersion` doesn't surface a response body today; pass null.
  const versionResult = await confluence.getCurrentPageVersion(auth.cloudId, pageId, auth.token);
  if (!versionResult.ok) {
    return classifyStatus(versionResult.status, null);
  }

  // A2 — lifecycle gate (archived/trashed). v2 PUT /pages/{id} would
  // either fail outright or resurrect a hidden page silently. Don't try.
  if (versionResult.pageStatus !== "current") {
    return {
      kind: "target-state-blocked",
      confluenceStatus: versionResult.pageStatus,
    };
  }

  // A2.b — existing draft-revision gate. v2's "DRAFT pages do not
  // support multiple versions" error fires when a draft revision sits
  // on top of the published page (even when pageStatus="current").
  // Probing `GET /pages/{id}?status=draft` returns 200 if a draft
  // exists. Writing a second draft would either fail with that 400 or
  // destroy the user's in-progress work — neither is acceptable.
  const draftProbe = await confluence.getExistingDraftRevision(
    auth.cloudId,
    pageId,
    auth.token,
  );
  if (draftProbe.exists) {
    return { kind: "target-state-blocked", confluenceStatus: "draft" };
  }

  // PUT the new PUBLISHED revision. Confluence v2 requires the body's
  // `version.number` to be `published_version + 1` when status="current".
  // `updatePage` internally adds +1 to the value we pass, so passing
  // `versionResult.version` produces `published_version + 1` on the
  // wire — what Confluence expects for a published-page update.
  //
  // 2026-05-21 — was `0` while we wrote drafts (where Confluence wants
  // the draft revision to start at 1). With status flipped to "current"
  // in the underlying client, 0 would 409 every time. Don't revert.
  const writeResult = await confluence.updatePage(
    auth.cloudId,
    pageId,
    versionResult.title,
    bodyHtml,
    versionResult.version,
    auth.token,
    { versionMessage, throwOnError: false },
  );

  if (writeResult.ok) {
    return {
      kind: "ok",
      response: { status: writeResult.status, body: writeResult.body },
      versionBeforePut: versionResult.version,
    };
  }

  // Concurrent edit raced us — refetch once and retry.
  if (writeResult.status === 409 && allowRetryOnConflict) {
    return attemptWrite({ ...params, allowRetryOnConflict: false });
  }

  return classifyStatus(writeResult.status, writeResult.errorBody);
}

function classifyStatus(status: number, errorBody: string | null): AttemptOutcome {
  if (status === 404) return { kind: "deleted", status, errorBody };
  if (status === 409) return { kind: "version-conflict", status, errorBody };
  if (status === 401 || status === 403) return { kind: "auth-failed", status, errorBody };
  if (status === 429) return { kind: "rate-limited", status, errorBody };
  // 400/422 — client-error: malformed draft body / unknown macro / sentinel
  // residue. Retrying with the same body will fail identically — surface to
  // the reviewer via applyErrorDetail.
  if (status === 400 || status === 422) return { kind: "client-error", status, errorBody };
  return { kind: "server-error", status, errorBody };
}

async function writeAuditRow(
  ctx: WriteProposalDraftContext,
  row: {
    orgId: string;
    proposalId: string;
    resource: string;
    bytes: number;
    durationMs: number;
    result: "ok" | "empty" | "error";
    errorMessage: string | null;
    errorBody?: string | null;
  },
): Promise<void> {
  // SourceFetchAudit has no dedicated body column today — concatenate the
  // (truncated) response body into errorMessage so it survives proposal
  // reaping for compliance/triage. Body capped to 8KB earlier; cap again
  // here as defense-in-depth in case a caller forgot.
  const bodyTrunc = row.errorBody ? row.errorBody.slice(0, 8000) : null;
  const composedErrorMessage = bodyTrunc
    ? `${row.errorMessage ?? "error"} | body: ${bodyTrunc}`
    : row.errorMessage;
  try {
    await ctx.prisma.sourceFetchAudit.create({
      data: {
        orgId: row.orgId,
        jobId: row.proposalId,
        jobName: "write-proposal-draft-to-confluence",
        provider: "confluence_write",
        resource: row.resource,
        bytes: row.bytes,
        durationMs: row.durationMs,
        result: row.result,
        errorMessage: composedErrorMessage,
        retainedUntil: null,
      },
    });
  } catch (err) {
    // Audit-write failure must not mask the original outcome — same
    // invariant as withEphemeralFetch's finally block.
    ctx.logger.warn({ err, proposalId: row.proposalId }, "writeback.audit-write-failed");
  }
}
