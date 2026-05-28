// F3 (B1) — Drafter worker job.
//
// Orchestrates one drafter run for a single DocUpdateProposal. Each step is
// delegated to a single-responsibility helper:
//   • Abstain gate   → abstainReasonFor*(ctx, proposal, settings)
//   • Page fetch     → ctx.fetchPageBody(...)  — caller-injected (DI)
//   • LLM call       → ctx.callClaude(...)     — caller-injected (DI)
//   • Validation     → validateDraftBody, assertSourcesAreSubset (A2)
//   • Budget         → ctx.ledger                — caller-injected (DI)
//   • Time           → ctx.now()                 — caller-injected (DI)
//
// SOLID notes:
//   • Single Responsibility — `generateDocUpdateDraft` is purely orchestration;
//     each branch delegates to a focused helper.
//   • Open/Closed — DrafterOutcome / DrafterAbstainReason are tagged unions;
//     adding a new outcome is additive.
//   • Liskov — `DrafterContext` is the contract; the production wrapper
//     (in a sibling file, B1.b) and test mocks share the same shape.
//   • Interface Segregation — DrafterContext only carries dependencies the
//     drafter needs; we don't drag in a full PrismaClient typing if we can
//     work through Prisma.TransactionClient.
//   • Dependency Inversion — the orchestrator depends on the abstractions
//     (interfaces) above, not on concrete implementations.
//
// Supersede rule (B5, follow-up) — when a proposal that already has a
// drafted body sees new BREAKING signals OR >50% evidence change OR is
// >14 days old with new transitions, the drafter should mark it
// `superseded` and create a new proposal. Hook is in place
// (`checkSupersedeNeeded`); the policy implementation is a follow-up task.

import type { Prisma, PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";

import { isBreakingSpecChange } from "@antatlas/shared";
import {
  PROPOSAL_DRAFT_SYSTEM_PROMPT,
  modelForRole,
  type CallClaudeUsage,
} from "../integrations/claude.client.js";
import {
  DrafterAbstainReason,
  InMemoryTokenLedger,
  TokenLedger,
  abstainReasonForValidation,
  appendSourcesFooter,
  assertSourcesAreSubset,
  extractSourcesLine,
  UnknownSourceIdError,
  validateDraftBody,
  MAX_DRAFT_BODY_BYTES,
  FORBIDDEN_TAG_PREFIXES,
  computeMaxOutputTokens,
  extractMacros,
  reinjectMacros,
  SentinelMismatchError,
  sliceAroundError,
  chooseDrafterRole,
  parsePatchOutput,
  applyPatches,
  autoRepairXhtml,
  assertStructuralConstraints,
  stripTrailingSourcesFooters,
  type ExtractedMacro,
  type PatchDocument,
  type AutoRepair,
  type StructuralViolation,
} from "./proposalDrafterUtils.js";

// ────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────

/** Per-org thresholds the drafter consults. Defaults mirror schema columns. */
export interface DrafterPolicy {
  matchScoreThreshold: number;     // < this → abstain "low-confidence"
  tokenBudgetPerHour: number;      // soft cap; over → abstain "budget-exhausted"
  tokenBudgetWindowMs: number;     // sliding window length
  draftMaxBytes: number;           // hard cap; over → abstain "oversized"
  draftModel: string;              // string written to DocUpdateProposal.draftModel
}

export const DEFAULT_DRAFTER_POLICY: DrafterPolicy = {
  // Drafter abstains "low-confidence" below this. Lowered from 70 to 30
  // (sprint 2026-05): auto-link uses 70, but the drafter has additional
  // safety gates (consent, missing-target, evergreen, validator, body-
  // size) so a stricter score gate just blocked the drafter from running
  // on pilot setups with moderate matches. Runner now reads
  // `config.LLM_DRAFTER_MATCH_SCORE_THRESHOLD` and overrides at context
  // construction — change the .env var to tune without code.
  matchScoreThreshold: 30,
  tokenBudgetPerHour: 10_000,
  tokenBudgetWindowMs: 60 * 60 * 1000,
  draftMaxBytes: MAX_DRAFT_BODY_BYTES,
  // Win #15b — model selection delegated to config via the role-resolver.
  // `modelForRole("drafter")` reads `config.LLM_DRAFTER_MODEL` at call time,
  // so env overrides apply. Default: claude-sonnet-4-6.
  draftModel: modelForRole("drafter"),
};

/** The page-content fetcher abstraction. The production wrapper passes a
 *  function that resolves the ConfluenceConnection by orgId and calls
 *  `withEphemeralFetch(getPageContent)`. Tests inject a stub. */
export interface PageBodyFetcher {
  fetchPageBody(args: {
    orgId: string;
    confluencePageId: string;
    jobId: string;
  }): Promise<string | null>;
}

/** The LLM bridge abstraction — same shape as `produceSummary`'s deps in
 *  freshnessSummary.ts so the test patterns match. `maxTokens` is optional
 *  so existing call sites that don't need it (and test mocks) can ignore
 *  it; the drafter passes a value derived from `consent.maxBodyBytes` so
 *  Claude never truncates a body that the abstain gate just admitted.
 *
 *  Win #16 — `model` is an optional override. When provided, the runner's
 *  lambda passes it to `callClaudeExtended` instead of the default drafter
 *  model bound at runner construction time. Used by the adaptive routing
 *  logic in the orchestrator to send simple proposals to Haiku.
 *
 *  A1 (prompt caching) — returns the response text PLUS usage tuple
 *  (input/output/cache tokens). The orchestrator forwards usage to
 *  DrafterRunLog. Test mocks return `{ text, usage: {} }`. */
export type CallClaudeFn = (
  system: string,
  user: string,
  maxTokens?: number,
  model?: string,
) => Promise<{ text: string; usage?: CallClaudeUsage }>;

/** Aggregate dependencies the drafter needs. The job wrapper (B1.b)
 *  constructs the production instance; tests construct mocks. */
export interface DrafterContext {
  prisma: PrismaClient | Prisma.TransactionClient;
  fetcher: PageBodyFetcher;
  callClaude: CallClaudeFn;
  ledger: TokenLedger;
  policy: DrafterPolicy;
  now(): Date;
  logger: {
    info(meta: unknown, msg: string): void;
    warn(meta: unknown, msg: string): void;
  };
}

/** Outcome of a single drafter run. Persisted to the `drafter.run`
 *  structured log; the API extension in C1 surfaces `draftError` to the
 *  frontend so the abstain banner has a reason. */
export type DrafterOutcome =
  | { outcome: "drafted"; proposalId: string; tokenUsage: number; bodyHash: string }
  | { outcome: "abstained"; proposalId: string; reason: DrafterAbstainReason; detail?: string }
  | { outcome: "noop-idempotent"; proposalId: string }
  | { outcome: "noop-status"; proposalId: string; observedStatus: string }
  | { outcome: "noop-not-found"; proposalId: string }
  | { outcome: "supersede-needed"; proposalId: string; reason: string };

// ────────────────────────────────────────────────────────────────────
// Helper types
// ────────────────────────────────────────────────────────────────────

interface LoadedProposal {
  proposalId: string;
  orgId: string;
  matchId: string;
  docSourceId: string;
  status: string;
  matchScore: number | null;
  matchStatus: string;
  matchRepoId: string | null;
  matchSpecId: string | null;
  evergreen: boolean;
  // L1 — per-doc opt-in. When true, the drafter rewrites macro-bearing
  // pages instead of abstaining.
  allowMacroStrip: boolean;
  confluencePageId: string | null;
  docSourceTitle: string;
  relatedEventIds: string[];
  // existing draft fields — used for idempotency comparison
  existingDraftBody: string | null;
  existingDraftEventIds: string[];
  existingDraftSignalIds: string[];
  // freshness state evidence — both arrays joined to the proposal's match
  evidenceEventIds: string[];
  evidenceSignalIds: string[];
}

/** Org-level toggles the drafter consults BEFORE any I/O. */
interface DrafterConsent {
  noLLMMode: boolean;
  docBodyToLLM: boolean;
  tokenBudgetPerHour: number;
  // K3 — per-org body-size override. Falls back to ctx.policy.draftMaxBytes
  // (the global MAX_DRAFT_BODY_BYTES default) when unset.
  maxBodyBytes: number;
  // T1 — when true, emit a bounded slice of Claude's raw response on
  // validator-failure abstain. Operator-only diagnostic. Default OFF.
  debugLogRawOnFailure: boolean;
}

// ────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────

/**
 * Run the drafter for a single proposal. Returns a structured outcome the
 * job wrapper writes to the `drafter.run` log.
 *
 * Never throws on expected failure paths (abstain, idempotent no-op,
 * proposal not found). Throws ONLY on programming errors or DB
 * unavailability that BullMQ should retry.
 */
export async function generateDocUpdateDraft(
  ctx: DrafterContext,
  proposalId: string,
): Promise<DrafterOutcome> {
  // 1. Load proposal + dependent rows
  const loaded = await loadProposalContext(ctx, proposalId);
  if (loaded === null) {
    ctx.logger.info({ proposalId }, "drafter.run: proposal not found");
    return { outcome: "noop-not-found", proposalId };
  }
  if (loaded.status !== "open") {
    ctx.logger.info(
      { proposalId, status: loaded.status },
      "drafter.run: skipping — proposal not open",
    );
    return { outcome: "noop-status", proposalId, observedStatus: loaded.status };
  }

  // 2. Consent gate — fast, no I/O
  const consent = await loadConsent(ctx, loaded.orgId);
  if (consent.noLLMMode || !consent.docBodyToLLM) {
    return await abstain(ctx, loaded, "no-consent", consent.noLLMMode ? "noLLMMode" : "docBodyToLLM=false");
  }

  // 3. Match-quality + evergreen gates
  if (loaded.matchScore !== null && loaded.matchScore < ctx.policy.matchScoreThreshold) {
    return await abstain(ctx, loaded, "low-confidence",
      `match.score=${loaded.matchScore} < threshold=${ctx.policy.matchScoreThreshold}`);
  }
  if (loaded.matchRepoId === null && loaded.matchSpecId === null) {
    return await abstain(ctx, loaded, "missing-target", "match has neither repoId nor specId");
  }
  if (loaded.evergreen) {
    return await abstain(ctx, loaded, "evergreen", "DocSource.evergreen=true");
  }

  // 4. Token budget — read-only, no I/O on Claude yet
  const used = await ctx.ledger.totalInWindow(
    loaded.orgId,
    ctx.policy.tokenBudgetWindowMs,
    ctx.now(),
  );
  if (used >= consent.tokenBudgetPerHour) {
    return await abstain(ctx, loaded, "budget-exhausted",
      `used=${used} budget=${consent.tokenBudgetPerHour}`);
  }

  // 5. Supersede check — B5 follow-up; for now we just observe
  const supersede = checkSupersedeNeeded(loaded);
  if (supersede !== null) {
    ctx.logger.warn(
      { proposalId, reason: supersede },
      "drafter.run: supersede needed but B5 not yet implemented; proceeding to re-draft same proposal",
    );
    // Intentional: B5 will turn this into a state transition. Today we
    // continue drafting the existing proposal so the user sees something.
  }

  // 6. Idempotency — same evidence + draft already present → no-op
  if (
    loaded.existingDraftBody !== null &&
    sameIdSet(loaded.existingDraftEventIds, loaded.evidenceEventIds) &&
    sameIdSet(loaded.existingDraftSignalIds, loaded.evidenceSignalIds)
  ) {
    ctx.logger.info({ proposalId }, "drafter.run: noop — existing draft matches current evidence");
    return { outcome: "noop-idempotent", proposalId };
  }

  // 7. Ephemeral page fetch
  if (loaded.confluencePageId === null) {
    return await abstain(ctx, loaded, "fetch-failed", "docSource has no confluencePageId");
  }
  let currentBody: string;
  try {
    const body = await ctx.fetcher.fetchPageBody({
      orgId: loaded.orgId,
      confluencePageId: loaded.confluencePageId,
      jobId: proposalId,
    });
    if (body === null) {
      return await abstain(ctx, loaded, "fetch-failed", "page body was null");
    }
    // Win #28 — strip any leaked `Sources: events=[…], signals=[…]`
    // lines from prior publishes BEFORE Claude sees the body. Without
    // this, Claude's patches preserve old footers (it doesn't know
    // they're internal audit metadata) and a NEW footer is appended
    // each cycle — published pages accumulated 7+ Sources lines over
    // repeated approves before this fix.
    currentBody = stripTrailingSourcesFooters(body);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return await abstain(ctx, loaded, "fetch-failed", detail);
  }

  // 8. Pre-LLM body checks — abstain on macros/oversized before paying
  // for tokens. K3: use consent.maxBodyBytes which is the per-org override
  // when set, falling back to ctx.policy.draftMaxBytes otherwise.
  const bodyBytes = Buffer.byteLength(currentBody, "utf8");
  if (bodyBytes > consent.maxBodyBytes) {
    return await abstain(
      ctx,
      loaded,
      "oversized",
      `body is ${bodyBytes} bytes; cap is ${consent.maxBodyBytes}`,
    );
  }
  // L1 + L2 — macro handling. Three branches:
  //   • macros + allowMacroStrip=true       → L1 path: rewrite and strip;
  //                                            persist draftStrippedMacros=true.
  //   • macros + allowMacroStrip=false      → L2 path: replace each macro
  //                                            with a sentinel before calling
  //                                            Claude, re-inject after.
  //   • no macros                            → straight path; nothing to do.
  const currentBodyHasMacros = containsForbiddenTag(currentBody);
  let macrosForL2: ExtractedMacro[] = [];
  let bodyForLLM = currentBody;
  let usingL2Preservation = false;
  if (currentBodyHasMacros && !loaded.allowMacroStrip) {
    // L2 path — replace macros with sentinels before Claude sees the body.
    const extracted = extractMacros(currentBody);
    macrosForL2 = extracted.macros;
    bodyForLLM = extracted.sanitized;
    usingL2Preservation = true;
    ctx.logger.info(
      { proposalId, macroCount: macrosForL2.length },
      "drafter.run: applying L2 macro-preservation sentinels",
    );
  }

  // 9. Build prompt + call Claude. L2: when sentinels are in play, send
  // the sanitized body and instruct Claude to preserve every sentinel
  // exactly. We re-inject the originals after validation.
  const evidence = await loadEvidence(ctx, loaded);
  const userMessage = buildDrafterPrompt({
    docTitle: loaded.docSourceTitle,
    currentBody: bodyForLLM,
    matchStatus: loaded.matchStatus,
    matchScore: loaded.matchScore,
    events: evidence.events,
    signals: evidence.signals,
    preserveMacroSentinels: usingL2Preservation,
  });

  // Win #16 — adaptive routing. Pure-data decision: when ALL safety
  // conditions hold (small body, no macros, no breaking signals, strong
  // match, few events) route to Haiku 4.5 (~50% wall-time). Otherwise
  // stay on Sonnet 4.6. The decision is logged for observability.
  const hasBreakingSignals = evidence.signals.some((s) =>
    isBreakingSpecChange(s.changeType),
  );
  const route = chooseDrafterRole({
    bodyBytes,
    hasMacros: currentBodyHasMacros,
    hasBreakingSignals,
    matchScore: loaded.matchScore,
    eventCount: evidence.events.length,
  });
  const chosenModel = modelForRole(route);
  ctx.logger.info(
    {
      proposalId,
      orgId: loaded.orgId,
      route,
      chosenModel,
      bodyBytes,
      hasMacros: currentBodyHasMacros,
      hasBreakingSignals,
      matchScore: loaded.matchScore,
      eventCount: evidence.events.length,
    },
    "drafter.run: routing decision",
  );

  // Win #14e — track per-run telemetry that lands on DrafterRunLog.
  // Filled progressively as we move through the pipeline; written
  // exactly once at the SUCCESS or POST-LLM ABSTAIN exit. Pre-LLM
  // abstains (consent, low-confidence, evergreen, etc.) are tracked
  // via the existing draftError column on the proposal.
  const runStartMs = ctx.now().getTime();
  let runAutoRepairs: readonly AutoRepair[] = [];
  let runStructuralIssues: readonly StructuralViolation[] = [];
  // A1 — cache-token telemetry captured from Claude's `message_start`
  // usage. Populated when the system prompt cache_control tag (set in
  // claude.client.ts) hits an existing cache entry. Threaded into every
  // post-LLM writeRunLog call below.
  let runCacheReadInputTokens: number | null = null;
  let runCacheCreationInputTokens: number | null = null;

  let llmRawJson: string;
  let estimatedTokens = 0;
  try {
    // Cap the Claude response at enough tokens to return the patch
    // document. Patches are dramatically smaller than full bodies
    // (Win #14), but we keep the body-derived cap for safety headroom —
    // the model returns when its output is complete; extra room doesn't
    // slow generation.
    const maxOutputTokens = computeMaxOutputTokens(consent.maxBodyBytes);
    const claudeResult = await ctx.callClaude(
      PROPOSAL_DRAFT_SYSTEM_PROMPT,
      userMessage,
      maxOutputTokens,
      chosenModel,
    );
    llmRawJson = claudeResult.text;
    // A1 — capture cache totals from the call's usage tuple. Null when
    // upstream didn't report them (e.g. test mock returning bare usage:{}).
    runCacheReadInputTokens = claudeResult.usage?.cacheReadInputTokens ?? null;
    runCacheCreationInputTokens =
      claudeResult.usage?.cacheCreationInputTokens ?? null;
    // Conservative token estimate: 1 token ≈ 4 chars (English). The patch
    // output is much smaller than the legacy full-body output, so this
    // estimate is dominated by the input.
    estimatedTokens = Math.ceil((userMessage.length + llmRawJson.length) / 4);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return await abstain(ctx, loaded, "invalid-output", `Claude call failed: ${detail}`);
  }

  // Win #14 — Parse the JSON patch document.
  let patchDoc: PatchDocument;
  try {
    patchDoc = parsePatchOutput(llmRawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRawJson.length, outcome: "abstained",
      abstainReason: "patch-malformed",
      autoRepairs: [], structuralIssues: [],
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(ctx, loaded, "patch-malformed", detail);
  }

  // Win #14 — Apply patches to the body Claude was given (which may be
  // the sentinel-sanitized form for L2). All-or-nothing: any patch
  // failure → abstain without modifying the original body.
  const applied = applyPatches(bodyForLLM, patchDoc.patches);
  if (!applied.ok) {
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRawJson.length, outcome: "abstained",
      abstainReason: "patch-not-applied",
      autoRepairs: [], structuralIssues: [],
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(
      ctx,
      loaded,
      "patch-not-applied",
      `${applied.reason} on patches[${applied.patchIndex}]: ${applied.find.slice(0, 120)}`,
    );
  }

  // Win #14c — Auto-repair common HTML5 regressions (unclosed <td>/<li>)
  // BEFORE constructing the validation-bound llmRaw. Observable: every
  // repair lands on DocUpdateProposal.draftAutoRepairs + the DrafterRunLog
  // row. No silent mutation.
  const repaired = autoRepairXhtml(applied.body);
  runAutoRepairs = repaired.repairs;
  if (repaired.repairs.length > 0) {
    ctx.logger.info(
      { proposalId, orgId: loaded.orgId, repairs: repaired.repairs },
      "drafter.run: auto-repaired XHTML regressions",
    );
  }

  // Reconstruct a legacy-compatible string (body + Sources footer) so the
  // downstream validators (assertSourcesAreSubset, validateDraftBody,
  // reinjectMacros) keep working without modification. The Sources line
  // is reconstructed from patchDoc.sources — same format as before.
  const sourcesFooter =
    `Sources: events=[${patchDoc.sources.events.join(",")}], ` +
    `signals=[${patchDoc.sources.signals.join(",")}]`;
  const llmRaw = `${repaired.repaired}\n\n${sourcesFooter}`;

  // 10. Validate Sources footer + body
  try {
    assertSourcesAreSubset(llmRaw, {
      events: evidence.events.map((e) => ({ id: e.id, commitHeadline: null, authorLogin: null, authoredAt: ctx.now() })),
      signals: evidence.signals.map((s) => ({ id: s.id, changeType: s.changeType, pointer: s.pointer, before: null, after: null })),
      docTitle: loaded.docSourceTitle,
      freshnessState: "stale",
      matchStatus: null,
      matchScore: null,
    });
  } catch (err) {
    const detail = err instanceof UnknownSourceIdError
      ? `model invented source ids: ${err.unknownIds.join(", ")}`
      : err instanceof Error ? err.message : String(err);
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRaw.length, outcome: "abstained",
      abstainReason: "invalid-output",
      autoRepairs: runAutoRepairs, structuralIssues: [],
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(ctx, loaded, "invalid-output", detail);
  }

  // Strip the Sources line for body validation.
  const sourcesLine = extractSourcesLine(llmRaw);
  const bodyOnly = sourcesLine !== null
    ? llmRaw.replace(sourcesLine, "").trimEnd()
    : llmRaw.trimEnd();

  const bodyValidation = validateDraftBody(bodyOnly);
  if (!bodyValidation.ok) {
    // T1 — operator-only diagnostic: when the per-org flag is on, emit a
    // bounded slice of Claude's raw output around the parser's reported
    // failure position. Gives us a real artifact to diagnose
    // `invalid-output` recurrences without dumping whole responses into
    // logs by default.
    if (consent.debugLogRawOnFailure) {
      ctx.logger.warn(
        {
          proposalId,
          orgId: loaded.orgId,
          rawLength: llmRaw.length,
          parserDetail: bodyValidation.detail,
          slice: sliceAroundError(llmRaw, bodyValidation.detail),
        },
        "drafter.run: raw Claude response (validator failed)",
      );
    }
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRaw.length, outcome: "abstained",
      abstainReason: abstainReasonForValidation(bodyValidation.reason),
      autoRepairs: runAutoRepairs, structuralIssues: [],
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(
      ctx,
      loaded,
      abstainReasonForValidation(bodyValidation.reason),
      bodyValidation.detail,
    );
  }

  // Win #14d — Structural validity check: AST child-relationship
  // constraints (e.g., <td> must be inside <tr>). Catches a class of
  // bugs that pass well-formedness but break Confluence rendering.
  runStructuralIssues = assertStructuralConstraints(bodyOnly);
  if (runStructuralIssues.length > 0) {
    const detail = runStructuralIssues
      .slice(0, 3)
      .map((v) => `<${v.tag}> must be inside <${v.expectedParents.join("|")}>, found inside ${v.actualParent ?? "<root>"}`)
      .join("; ");
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRaw.length, outcome: "abstained",
      abstainReason: "structural-invalid",
      autoRepairs: runAutoRepairs, structuralIssues: runStructuralIssues,
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(ctx, loaded, "structural-invalid", detail);
  }

  // 11. Persist + record token usage.
  //
  // When the model emitted its own Sources line, preserve `llmRaw` so the
  // model's choice of WHICH ids it cited is kept (a subset, as asserted
  // above). When the model omitted the footer, append a defensive one
  // citing ALL evidence ids — matches the summary path in produceSummary.
  const finalBody = sourcesLine !== null
    ? llmRaw.trimEnd()
    : appendSourcesFooter(bodyOnly, {
        events: evidence.events.map((e) => ({ id: e.id, commitHeadline: null, authorLogin: null, authoredAt: ctx.now() })),
        signals: evidence.signals.map((s) => ({ id: s.id, changeType: s.changeType, pointer: s.pointer, before: null, after: null })),
        docTitle: loaded.docSourceTitle,
        freshnessState: "stale",
        matchStatus: null,
        matchScore: null,
      });

  // L2 — re-inject original macros in place of each sentinel. If any
  // sentinel was dropped, duplicated, or hallucinated, abstain rather
  // than persist a body with leaky `<!--ANTATLAS-MACRO-N-->` comments
  // OR with missing macros. The original page is untouched on abstain.
  let bodyWithMacros: string;
  try {
    bodyWithMacros = usingL2Preservation
      ? reinjectMacros(finalBody, macrosForL2)
      : finalBody;
  } catch (err) {
    const detail = err instanceof SentinelMismatchError
      ? err.message
      : err instanceof Error ? err.message : String(err);
    await writeRunLog(ctx, loaded, {
      route, chosenModel, runStartMs, bodyBytes,
      outputBytes: llmRaw.length, outcome: "abstained",
      abstainReason: "macro-sentinel-mismatch",
      autoRepairs: runAutoRepairs, structuralIssues: runStructuralIssues,
      cacheReadInputTokens: runCacheReadInputTokens,
      cacheCreationInputTokens: runCacheCreationInputTokens,
    });
    return await abstain(ctx, loaded, "macro-sentinel-mismatch", detail);
  }
  // Win #31 — strip the audit-only Sources footer before persisting.
  // The footer is redundant with `draftEventIds[]` / `draftSignalIds[]`
  // columns (populated below), and the diff view + writeback both
  // read this body — neither needs the footer. Strip here so the
  // customer-visible body is never tainted by audit string.
  const persistedBody = stripTrailingSourcesFooters(bodyWithMacros);
  const bodyHash = sha256Hex(persistedBody);
  await ctx.prisma.docUpdateProposal.update({
    where: { id: proposalId },
    data: {
      draftBody: persistedBody,
      draftBodyHash: bodyHash,
      draftedAt: ctx.now(),
      draftEventIds: evidence.events.map((e) => e.id),
      draftSignalIds: evidence.signals.map((s) => s.id),
      // Win #16 — record the actually-used model (adaptive route), not
      // the policy's static default. Lets observability + retroactive
      // quality analysis see which model produced each draft.
      draftModel: chosenModel,
      draftError: null,
      // Win #14c — surface auto-repair operations to reviewers via the
      // proposal row. Empty array = clean run; non-null = drafter exists
      // for this proposal; populated = repairs were applied.
      draftAutoRepairs: runAutoRepairs as unknown as Prisma.InputJsonValue,
      // L1 — propagate the "macros will be stripped" signal to the
      // proposal so the diff view can warn the reviewer.
      draftStrippedMacros: currentBodyHasMacros && loaded.allowMacroStrip,
    },
  });
  await ctx.ledger.recordUsage(loaded.orgId, estimatedTokens, ctx.now());
  await writeRunLog(ctx, loaded, {
    route, chosenModel, runStartMs, bodyBytes,
    outputBytes: Buffer.byteLength(persistedBody, "utf8"),
    outcome: "drafted",
    autoRepairs: runAutoRepairs, structuralIssues: runStructuralIssues,
    cacheReadInputTokens: runCacheReadInputTokens,
    cacheCreationInputTokens: runCacheCreationInputTokens,
  });

  ctx.logger.info(
    {
      proposalId,
      orgId: loaded.orgId,
      model: chosenModel,
      estimatedTokens,
      eventCount: evidence.events.length,
      signalCount: evidence.signals.length,
    },
    "drafter.run: drafted",
  );

  return { outcome: "drafted", proposalId, tokenUsage: estimatedTokens, bodyHash };
}

// ────────────────────────────────────────────────────────────────────
// Pipeline helpers (each: single responsibility)
// ────────────────────────────────────────────────────────────────────

async function loadProposalContext(
  ctx: DrafterContext,
  proposalId: string,
): Promise<LoadedProposal | null> {
  const proposal = await ctx.prisma.docUpdateProposal.findUnique({
    where: { id: proposalId },
    include: {
      match: {
        select: {
          id: true,
          status: true,
          score: true,
          repoId: true,
          specId: true,
        },
      },
      docSource: {
        select: {
          id: true,
          title: true,
          evergreen: true,
          allowMacroStrip: true,
          confluencePage: { select: { confluencePageId: true } },
        },
      },
    },
  });
  if (!proposal || !proposal.match || !proposal.docSource) return null;
  const freshness = await ctx.prisma.docFreshnessState.findUnique({
    where: { orgId_docSourceId: { orgId: proposal.orgId, docSourceId: proposal.docSourceId } },
    select: { evidenceEventIds: true, evidenceSignalIds: true },
  });
  return {
    proposalId: proposal.id,
    orgId: proposal.orgId,
    matchId: proposal.matchId,
    docSourceId: proposal.docSourceId,
    status: proposal.status,
    matchScore: proposal.match.score,
    matchStatus: proposal.match.status,
    matchRepoId: proposal.match.repoId,
    matchSpecId: proposal.match.specId,
    evergreen: proposal.docSource.evergreen,
    allowMacroStrip: proposal.docSource.allowMacroStrip ?? false,
    confluencePageId: proposal.docSource.confluencePage?.confluencePageId ?? null,
    docSourceTitle: proposal.docSource.title,
    relatedEventIds: proposal.relatedEventIds,
    existingDraftBody: proposal.draftBody,
    existingDraftEventIds: proposal.draftEventIds,
    existingDraftSignalIds: proposal.draftSignalIds,
    evidenceEventIds: freshness?.evidenceEventIds ?? proposal.relatedEventIds,
    evidenceSignalIds: freshness?.evidenceSignalIds ?? [],
  };
}

async function loadConsent(ctx: DrafterContext, orgId: string): Promise<DrafterConsent> {
  const settings = await ctx.prisma.organizationSettings.findUnique({
    where: { orgId },
  });
  return {
    noLLMMode: settings?.noLLMMode ?? false,
    docBodyToLLM: settings?.docBodyToLLM ?? false,
    tokenBudgetPerHour: settings?.drafterTokenBudgetPerHour ?? ctx.policy.tokenBudgetPerHour,
    maxBodyBytes: settings?.drafterMaxBodyBytes ?? ctx.policy.draftMaxBytes,
    debugLogRawOnFailure: settings?.drafterDebugLogRawOnFailure ?? false,
  };
}

async function loadEvidence(ctx: DrafterContext, loaded: LoadedProposal): Promise<{
  events: { id: string; commitHeadline: string | null; authorLogin: string | null; authoredAt: Date }[];
  signals: { id: string; changeType: string; pointer: string; before: unknown; after: unknown }[];
}> {
  const events = loaded.evidenceEventIds.length > 0
    ? await ctx.prisma.repoChangeEvent.findMany({
        where: { id: { in: loaded.evidenceEventIds } },
        select: {
          id: true,
          commitHeadline: true,
          authorLogin: true,
          authoredAt: true,
        },
        orderBy: { authoredAt: "desc" },
      })
    : [];
  const signals = loaded.evidenceSignalIds.length > 0
    ? await ctx.prisma.specChangeSignal.findMany({
        where: { id: { in: loaded.evidenceSignalIds } },
        select: { id: true, changeType: true, pointer: true, before: true, after: true },
      })
    : [];
  return {
    events,
    signals: signals.map((s) => ({ ...s, changeType: String(s.changeType) })),
  };
}

interface BuildDrafterPromptInput {
  docTitle: string;
  currentBody: string;
  matchStatus: string;
  matchScore: number | null;
  events: { id: string; commitHeadline: string | null; authoredAt: Date }[];
  signals: { id: string; changeType: string; pointer: string; before: unknown; after: unknown }[];
  // L2 — true when the body contains macro sentinels Claude must preserve.
  // The prompt gets an extra paragraph instructing Claude not to modify
  // the `<!--ANTATLAS-MACRO-N-->` comments. Defaults false.
  preserveMacroSentinels?: boolean;
}

/** Build the user message Claude sees. Pure — exported for direct test. */
export function buildDrafterPrompt(input: BuildDrafterPromptInput): string {
  const confidence = input.matchScore !== null
    ? `${input.matchStatus} (confidence ${input.matchScore}/100)`
    : input.matchStatus;
  const eventLines = input.events.length > 0
    ? input.events.map((e) =>
        `  - id=${e.id} | ${e.authoredAt.toISOString().slice(0, 10)} | ${e.commitHeadline ?? "(no message)"}`,
      ).join("\n")
    : "  (none)";
  const signalLines = input.signals.length > 0
    ? input.signals.map((s) => {
        const before = s.before === null || s.before === undefined ? "(none)" : JSON.stringify(s.before).slice(0, 2000);
        const after = s.after === null || s.after === undefined ? "(none)" : JSON.stringify(s.after).slice(0, 2000);
        return [
          `  - id=${s.id} | ${s.changeType} at ${s.pointer}`,
          `      before: ${before}`,
          `      after:  ${after}`,
        ].join("\n");
      }).join("\n")
    : "  (none)";
  // L2 — when the body has macro sentinels we need Claude to preserve
  // them verbatim. Folded into the user message so it's tied to this
  // specific request's sentinels rather than the shared system prompt.
  const sentinelInstruction = input.preserveMacroSentinels
    ? [
        "",
        "CRITICAL: The body contains `<!--ANTATLAS-MACRO-N-->` HTML comments.",
        "These are placeholders for Confluence macros we'll re-inject after",
        "your response. You MUST preserve EVERY sentinel exactly as it appears,",
        "in the same position relative to the surrounding prose. Do NOT remove,",
        "modify, renumber, or fabricate new sentinels. If a sentinel doesn't",
        "make sense for the updated content, leave it where it is anyway —",
        "we'll handle the macro on our side.",
      ].join("\n")
    : "";
  return [
    `DOCUMENTATION PAGE: "${input.docTitle}"`,
    `MATCH: ${confidence}`,
    "",
    "CURRENT BODY (Confluence storage format):",
    input.currentBody,
    "",
    "EVIDENCE — commits since this doc was last updated:",
    eventLines,
    "",
    "EVIDENCE — breaking spec change signals:",
    signalLines,
    sentinelInstruction,
    "",
    "Produce the UPDATED full body per the system prompt rules.",
    "End with: Sources: events=[<ids>], signals=[<ids>]",
  ].join("\n");
}

/**
 * Supersede detection — B5 follow-up. The decision rules (per system-design
 * memo §3): new BREAKING signal OR >50% evidence-set change OR draft >14d
 * old AND new transitions. For now we only DETECT and log; B5 wires the
 * actual state transition.
 *
 * Exported for direct unit-testing of the predicate.
 */
export function checkSupersedeNeeded(loaded: LoadedProposal): string | null {
  if (loaded.existingDraftBody === null) return null;
  if (loaded.existingDraftEventIds.length === 0 && loaded.existingDraftSignalIds.length === 0) {
    return null;
  }
  // Evidence-set churn — >50% of previous IDs are missing now.
  const prevEvents = new Set(loaded.existingDraftEventIds);
  const currEvents = new Set(loaded.evidenceEventIds);
  let staleEventCount = 0;
  for (const id of prevEvents) if (!currEvents.has(id)) staleEventCount++;
  if (prevEvents.size > 0 && staleEventCount / prevEvents.size > 0.5) {
    return `evidence churn: ${staleEventCount}/${prevEvents.size} events no longer in current evidence`;
  }
  return null;
}

function containsForbiddenTag(xhtml: string): boolean {
  // Fast pre-check before invoking the full validator on the FETCHED body
  // (not the LLM output). We're checking the source body here, not the
  // drafter's output. A naive includes() is OK because we're looking at
  // text the user authored in Confluence; we won't hit pathological
  // whitespace-prefix tricks here.
  const lower = xhtml.toLowerCase();
  for (const prefix of FORBIDDEN_TAG_PREFIXES) {
    if (lower.includes(`<${prefix}`)) return true;
  }
  return false;
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  for (const id of b) if (!set.has(id)) return false;
  return true;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

async function abstain(
  ctx: DrafterContext,
  loaded: LoadedProposal,
  reason: DrafterAbstainReason,
  detail?: string,
): Promise<DrafterOutcome> {
  await ctx.prisma.docUpdateProposal.update({
    where: { id: loaded.proposalId },
    data: { draftError: reason },
  });
  ctx.logger.info(
    { proposalId: loaded.proposalId, orgId: loaded.orgId, reason, detail },
    "drafter.run: abstained",
  );
  return { outcome: "abstained", proposalId: loaded.proposalId, reason, detail };
}

/**
 * Win #14e — persist a structured row per drafter run, drafted OR
 * abstained. Called exclusively from POST-LLM exit points (i.e., after
 * `chosenModel` is bound). Pre-LLM abstains (consent, low-confidence,
 * evergreen, oversized) are tracked via the existing `draftError`
 * column on the proposal — they don't go through the LLM, so the
 * route/model fields would be meaningless.
 *
 * Failures here are swallowed — telemetry must NEVER fail the drafter.
 */
interface RunLogInput {
  route: string;
  chosenModel: string;
  runStartMs: number;
  bodyBytes: number;
  outputBytes: number | null;
  outcome: "drafted" | "abstained";
  abstainReason?: DrafterAbstainReason;
  autoRepairs: readonly { pattern: string; count: number; example: string }[];
  structuralIssues: readonly { tag: string; expectedParents: readonly string[]; actualParent: string | null }[];
  // A1 — prompt-cache telemetry from Anthropic's message_start.usage.
  // Null when the call didn't surface them (test mocks, older clients).
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}

async function writeRunLog(
  ctx: DrafterContext,
  loaded: LoadedProposal,
  input: RunLogInput,
): Promise<void> {
  try {
    await (ctx.prisma as PrismaClient).drafterRunLog.create({
      data: {
        orgId: loaded.orgId,
        proposalId: loaded.proposalId,
        route: input.route,
        model: input.chosenModel,
        outcome: input.outcome,
        abstainReason: input.abstainReason ?? null,
        inputBytes: input.bodyBytes,
        outputBytes: input.outputBytes,
        elapsedMs: ctx.now().getTime() - input.runStartMs,
        autoRepairs: input.autoRepairs as unknown as Prisma.InputJsonValue,
        structuralIssues: input.structuralIssues as unknown as Prisma.InputJsonValue,
        cacheReadInputTokens: input.cacheReadInputTokens,
        cacheCreationInputTokens: input.cacheCreationInputTokens,
      },
    });
  } catch (err) {
    ctx.logger.warn(
      { err, proposalId: loaded.proposalId },
      "drafter.run: failed to persist DrafterRunLog (non-fatal)",
    );
  }
}

// ────────────────────────────────────────────────────────────────────
// Convenience: build a context using the in-memory ledger (tests/dev)
// ────────────────────────────────────────────────────────────────────

/** Construct a DrafterContext with an in-memory ledger and the default
 *  policy. Production wraps this with a backed ledger (B3). */
export function makeDrafterContext(args: Omit<DrafterContext, "ledger" | "policy"> & {
  ledger?: TokenLedger;
  policy?: DrafterPolicy;
}): DrafterContext {
  return {
    ...args,
    ledger: args.ledger ?? new InMemoryTokenLedger(),
    policy: args.policy ?? DEFAULT_DRAFTER_POLICY,
  };
}
