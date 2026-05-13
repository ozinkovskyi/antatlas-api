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

// ──────────────────────────────────────────────────────────────────────
// Public types
// ──────────────────────────────────────────────────────────────────────

export interface ConfluenceWriter {
  getValidToken(orgId: string): Promise<{ token: string; cloudId: string; siteUrl: string }>;
  getCurrentPageVersion(
    cloudId: string,
    pageId: string,
    token: string,
  ): Promise<{ ok: true; version: number; title: string } | { ok: false; status: number }>;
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
}

export type WriteProposalDraftOutcome =
  | { kind: "applied"; proposalId: string; confluenceDraftLink: string }
  | { kind: "superseded"; proposalId: string; reason: "target-deleted" }
  | {
      kind: "open";
      proposalId: string;
      reason: "version-conflict" | "auth-failed" | "rate-limited";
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
      data: { status: "open", applyingAt: null, applyError: "no-draft-body" },
    });
    ctx.logger.warn({ proposalId }, "writeback: applying row has no draftBody — reset to open");
    return { kind: "noop-no-draft", proposalId };
  }

  // 4. Only confluence is supported as a write target right now.
  if (proposal.docSource.provider !== "confluence") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, applyError: "unsupported-provider" },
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
      data: { status: "open", applyingAt: null, applyError: "auth-failed" },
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
  const versionMessage = `Suggested by AntAtlas (proposal ${proposalId})`;
  const writeResult = await attemptWrite({
    confluence: ctx.confluence,
    auth,
    pageId: proposal.docSource.externalId,
    bodyHtml: proposal.draftBody,
    versionMessage,
    allowRetryOnConflict: true,
  });

  // 7. Branch on outcome.
  if (writeResult.kind === "ok") {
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
    });
    ctx.logger.warn({ proposalId }, "writeback.target-deleted");
    return { kind: "superseded", proposalId, reason: "target-deleted" };
  }

  if (writeResult.kind === "auth-failed") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, applyError: "auth-failed" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: `auth-failed:${writeResult.status}`,
    });
    return { kind: "open", proposalId, reason: "auth-failed" };
  }

  if (writeResult.kind === "rate-limited") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, applyError: "rate-limited" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: "rate-limited",
    });
    return { kind: "open", proposalId, reason: "rate-limited" };
  }

  if (writeResult.kind === "version-conflict") {
    await ctx.prisma.docUpdateProposal.update({
      where: { id: proposalId },
      data: { status: "open", applyingAt: null, applyError: "version-conflict" },
    });
    await writeAuditRow(ctx, {
      orgId: proposal.orgId,
      proposalId,
      resource: proposal.docSource.externalId,
      bytes: proposal.draftBody.length,
      durationMs: Date.now() - start,
      result: "error",
      errorMessage: "version-conflict",
    });
    return { kind: "open", proposalId, reason: "version-conflict" };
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
  });
  throw new WriteProposalDraftRetryable(
    `Confluence write returned ${writeResult.status} — retrying via BullMQ`,
  );
}

// ──────────────────────────────────────────────────────────────────────
// Internals
// ──────────────────────────────────────────────────────────────────────

type AttemptOutcome =
  | { kind: "ok"; response: { status: number; body: { id: string; title: string; _links: { webui: string } } | null } }
  | { kind: "deleted"; status: number }
  | { kind: "version-conflict"; status: number }
  | { kind: "auth-failed"; status: number }
  | { kind: "rate-limited"; status: number }
  | { kind: "server-error"; status: number };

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
  const versionResult = await confluence.getCurrentPageVersion(auth.cloudId, pageId, auth.token);
  if (!versionResult.ok) {
    return classifyStatus(versionResult.status);
  }

  // PUT with our +1 version.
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
    return { kind: "ok", response: { status: writeResult.status, body: writeResult.body } };
  }

  // Concurrent edit raced us — refetch once and retry.
  if (writeResult.status === 409 && allowRetryOnConflict) {
    return attemptWrite({ ...params, allowRetryOnConflict: false });
  }

  return classifyStatus(writeResult.status);
}

function classifyStatus(status: number): AttemptOutcome {
  if (status === 404) return { kind: "deleted", status };
  if (status === 409) return { kind: "version-conflict", status };
  if (status === 401 || status === 403) return { kind: "auth-failed", status };
  if (status === 429) return { kind: "rate-limited", status };
  return { kind: "server-error", status };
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
  },
): Promise<void> {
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
        errorMessage: row.errorMessage,
        retainedUntil: null,
      },
    });
  } catch (err) {
    // Audit-write failure must not mask the original outcome — same
    // invariant as withEphemeralFetch's finally block.
    ctx.logger.warn({ err, proposalId: row.proposalId }, "writeback.audit-write-failed");
  }
}
