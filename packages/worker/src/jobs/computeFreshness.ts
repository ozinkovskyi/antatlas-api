import type { Job } from "bullmq";
import { PrismaClient, FreshnessSkipReason, type MatchStatus } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  BREAKING_SPEC_CHANGES,
  JOBS,
  commitKindMultiplier,
  computeStaleDays,
  decideFreshnessFromEvents,
  resolveFreshnessConfig,
  scoreFromStaleDays,
  isScoreDowngrade,
  isFreshnessEligible,
  maybeCreateProposal,
  persistDocFreshnessFromDecision,
  enqueue,
  deriveJobId,
  ComputeFreshnessPayloadSchema,
  type BreakingSpecSignalInput,
  type CommitKind,
  type ComputeFreshnessPayload,
  type FreshnessScore,
  type GenerateDocUpdateDraftPayload,
  type RelevantEventInput,
} from "@antatlas/shared";
import { SUMMARY_SYSTEM_PROMPT, makeRoleCaller } from "../integrations/claude.client.js";
import { PrismaUsageRecorder } from "../integrations/metered.js";
import {
  produceSummary,
  type EventEvidence,
  type SignalEvidence,
} from "./freshnessSummary.js";
import { llmQueue } from "../queues.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("computeFreshness");

// Severity rank for FreshnessScore. Used to take the worst of the two
// freshness tracks (legacy calendar bucket vs new signal-aware state) so
// neither one can hide the other.
const SCORE_SEVERITY: Record<FreshnessScore, number> = {
  fresh: 0,
  drifting: 1,
  stale: 2,
  dead: 3,
};

// Win #17 — pre-drafter low-signal gate. By the time we reach a drafter
// enqueue site below, events have already passed Filter 2 (each surviving
// event has weight >= cfg.relevanceThreshold, default 0.4). So "low signal"
// here means: only ≤1 such event AND a weak match score. These proposals
// would almost certainly hit `low-confidence` or `invalid-output` abstain
// after the drafter spends 5-30s of Claude time — skipping saves that
// budget and surfaces the same UX (abstain banner) immediately.
const LOW_SIGNAL_EVENT_THRESHOLD = 1;
const LOW_SIGNAL_MATCH_THRESHOLD = 50;

function isLowSignalProposal(
  eventCount: number,
  matchScore: number | null,
): boolean {
  return (
    eventCount <= LOW_SIGNAL_EVENT_THRESHOLD &&
    (matchScore ?? 0) < LOW_SIGNAL_MATCH_THRESHOLD
  );
}

/** Coerce the new-track FreshnessState (which has "unknown") to a legacy
 *  FreshnessScore value ("unknown" → "fresh", caps at "stale"). */
function stateToScore(state: string | null | undefined): FreshnessScore {
  if (state === "drifting" || state === "stale") return state;
  return "fresh";
}

/** Return whichever score is higher severity. */
function worstScore(a: FreshnessScore, b: FreshnessScore): FreshnessScore {
  return SCORE_SEVERITY[a] >= SCORE_SEVERITY[b] ? a : b;
}

export async function process(job: Job<ComputeFreshnessPayload>) {
  const logger = sharedLogger("computeFreshness", job);
  // ATL-016 — validate payload shape at the consumer entry. ZodError
  // propagates to BullMQ's retry policy; structured log + DLQ on exhaustion.
  ComputeFreshnessPayloadSchema.parse(job.data);
  try {
    return await runCompute(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // B5.1: mirror the success-path gate — a targeted compute (pageIds present)
    // must not stamp syncStage on the connection, regardless of outcome.
    //
    // P1 incremental linking (2026-05-14): when `advanceSyncStage` is set,
    // the targeted compute IS the refresh chain's final stage. A failure
    // must still surface in syncStage so the UI clears the spinner.
    if (!job.data.pageIds || job.data.advanceSyncStage) {
      await prisma.confluenceConnection.update({
        where: { orgId: job.data.orgId },
        data: { syncStage: "done", syncFinishedAt: new Date(), syncError: message },
      }).catch(() => {});
    }
    throw err;
  }
}

async function runCompute(job: Job<ComputeFreshnessPayload>) {
  const logger = sharedLogger("computeFreshness", job);
  const { orgId, pageIds, advanceSyncStage } = job.data;
  logger.info({ orgId, targeted: !!pageIds, advanceSyncStage }, "Starting freshness computation");

  const callSummarizerClaude = makeRoleCaller("summarizer", {
    orgId,
    recorder: new PrismaUsageRecorder(prisma),
    jobId: job.id,
  });

  // P1 cancel (2026-05-14): mirror linkDocsToCode's gate. Only refresh-
  // chain computes (no pageIds OR advanceSyncStage=true) participate in
  // cooperative cancellation. The check is fault-tolerant: a failing
  // findUnique (typical in unit tests without a fully-mocked prisma)
  // falls through to the normal compute path rather than throwing.
  if (!pageIds || advanceSyncStage) {
    let conn: { syncCancelRequestedAt: Date | null } | null = null;
    try {
      conn = await prisma.confluenceConnection.findUnique({
        where: { orgId },
        select: { syncCancelRequestedAt: true },
      });
    } catch {
      conn = null;
    }
    if (conn?.syncCancelRequestedAt != null) {
      await prisma.confluenceConnection.update({
        where: { orgId },
        data: { syncStage: "cancelled", syncFinishedAt: new Date(), syncError: null },
      }).catch(() => {});
      logger.info({ orgId }, "computeFreshness cancelled by user — skipping compute stage");
      return;
    }
  }

  // P2.4 / P2.5 / P2.6 — resolve per-org config once per job. Defaults
  // apply when the org hasn't customized anything; explicit overrides
  // win on a per-field basis. Reading at job start (not per-page) is
  // fine because settings rarely change during a job's lifetime, and a
  // mid-job change would correctly be picked up on the next run.
  const settings = await prisma.organizationSettings.findUnique({ where: { orgId } });
  const cfg = resolveFreshnessConfig(settings);

  const pages = await prisma.confluencePage.findMany({
    where: {
      space: { orgId },
      ...(pageIds ? { id: { in: pageIds } } : {}),
    },
    include: {
      docCodeRefs: {
        include: { file: { select: { lastCommitDate: true, lastCommitSha: true, lastCommitAuthor: true, repo: { select: { name: true } } } } },
      },
      freshnessScores: { orderBy: { computedAt: "desc" }, take: 1 },
    },
  });

  const downgrades: Array<{ orgId: string; pageId: string; previousScore: string; newScore: string }> = [];
  const FRESHNESS_CONCURRENCY = 3;

  // Structured per-page skip event so the diagnostics endpoint can answer
  // "why is this repo silent?" without a SQL query. One row per skipped
  // page — fire-and-forget; a failed audit write must not fail the job.
  async function recordSkip(
    reason: FreshnessSkipReason,
    ctx: { pageId?: string | null; docSourceId?: string | null; repoId?: string | null },
  ) {
    try {
      await prisma.freshnessSkipEvent.create({
        data: {
          orgId,
          reason,
          pageId: ctx.pageId ?? null,
          docSourceId: ctx.docSourceId ?? null,
          repoId: ctx.repoId ?? null,
        },
      });
    } catch (err) {
      logger.warn({ err, reason, orgId }, "Failed to record freshness skip event");
    }
  }

  async function processPage(page: (typeof pages)[0]): Promise<void> {
    const linkedFiles = page.docCodeRefs
      .filter((ref) => ref.file !== null)
      .map((ref) => ref.file!);

    const docLastUpdatedAt = page.lastUpdatedAt;
    let codeLastChangedAt: Date | null = null;
    for (const file of linkedFiles) {
      if (file.lastCommitDate && (!codeLastChangedAt || file.lastCommitDate > codeLastChangedAt)) {
        codeLastChangedAt = file.lastCommitDate;
      }
    }

    // Trust gate: only matches with status auto_linked or confirmed AND a non-null
    // target (repo or spec) produce real freshness. A match whose Repository was
    // deleted has its FK set to null but keeps its status — without this orphan
    // check, computeFreshness would emit "fresh" (T10 regression).
    // Pages without a docSource cannot participate in the new freshness model at all.
    // ATL-031 audit (2026-06-07): DocCodeMatch has
    // `@@unique([orgId, docSourceId])` (schema.prisma:863), so at most
    // one row can exist per (orgId, docSourceId) pair — `findFirst` +
    // `orderBy: decidedAt desc` is defensive scaffolding from before
    // the constraint landed; the orderBy is meaningless against a
    // 1-row set. NOT refactored to `findUnique` because a sibling
    // call to `docCodeMatch.findUnique({ where: { id } })` in
    // `maybeCreateProposal` shares the same mock surface in tests —
    // keeping `findFirst` here preserves the test-mock segregation.
    // Audit SQL: `SELECT orgId, docSourceId, COUNT(*) FROM
    // doc_code_matches GROUP BY orgId, docSourceId HAVING COUNT(*) >
    // 1` — must always return 0 rows.
    const match = page.docSourceId
      ? await prisma.docCodeMatch.findFirst({
          where: { orgId, docSourceId: page.docSourceId },
          // S2.2 — include score so the change-summary prompt can hedge
          // phrasing when the link itself is low-confidence.
          select: { id: true, status: true, score: true, repoId: true, specId: true },
          orderBy: { decidedAt: "desc" },
        })
      : null;
    const matchStatus: MatchStatus | null = match?.status ?? null;
    const hasTarget = match !== null && (match.repoId !== null || match.specId !== null);
    const trusted = matchStatus !== null && isFreshnessEligible(matchStatus) && hasTarget;
    // When a trusted status survives but the target FK was set null (e.g. the
    // Repository was deleted), do NOT let the freshness writer treat the match
    // as trusted — without a target there is nothing to compare against, and
    // computeDocFreshness would emit a fabricated "fresh" with all-null inputs.
    // Coerce to null so it falls through to the untrusted "unknown" branch.
    const matchStatusForFreshness: MatchStatus | null =
      matchStatus !== null && isFreshnessEligible(matchStatus) && !hasTarget
        ? null
        : matchStatus;

    // Spec drift: when the matched spec's source-of-truth file changed after
    // the doc was last updated, the doc is drifting even if no code file did.
    // Spec-only matches (no repoId) rely entirely on this signal.
    let specLastChangedAt: Date | null = null;
    if (match?.specId) {
      const spec = await prisma.spec.findUnique({
        where: { id: match.specId },
        select: { lastModifiedAt: true },
      });
      specLastChangedAt = spec?.lastModifiedAt ?? null;
    }

    // P1.4a — event-driven freshness path. Pull RepoChangeEvent rows for the
    // matched repo where at least one ChangedFileSignal carries weight ≥
    // RELEVANCE_THRESHOLD (Filter 2). Pull SpecChangeSignal rows for the
    // matched spec where the changeType is in BREAKING_SPEC_CHANGES (Filter 3).
    let relevantEvents: RelevantEventInput[] = [];
    let breakingSpecSignals: BreakingSpecSignalInput[] = [];

    if (match?.repoId && docLastUpdatedAt) {
      // P2.4 — pull category alongside weight so we can recompute the
      // effective weight from cfg.categoryWeights at decision time. The
      // stored weight reflects the org's policy at classify-time; if the
      // org has overridden category weights since, we'd otherwise apply
      // a stale weight to recent events. Using cfg.categoryWeights[cat]
      // makes overrides take effect on the next freshness run without
      // a backfill.
      const events = await prisma.repoChangeEvent.findMany({
        where: {
          repoId: match.repoId,
          authoredAt: { gt: docLastUpdatedAt },
        },
        select: {
          id: true,
          authoredAt: true,
          commitKind: true,                 // P2.8
          commitHeadline: true,             // S2.2 — fed into LLM summary
          authorLogin: true,                // S2.2 — fed into LLM summary
          fileSignals: {
            select: { weight: true, category: true },
          },
        },
        orderBy: { authoredAt: "desc" },
        take: 100,
      });
      relevantEvents = events
        .map((e) => {
          // P2.4 — recompute effective weight per signal using current org
          // config; pick the highest in the event. P2.8 — multiply by the
          // commit-kind multiplier (refactor/chore/style/build/ci/docs/
          // test → 0.5×; everything else → 1.0×). Events whose final
          // weight falls below the threshold are filtered out.
          let topWeight = 0;
          for (const sig of e.fileSignals) {
            const effective = cfg.categoryWeights[sig.category] ?? sig.weight;
            if (effective > topWeight) topWeight = effective;
          }
          const kindMult = commitKindMultiplier(e.commitKind as CommitKind | null);
          return {
            eventId: e.id,
            authoredAt: e.authoredAt,
            weight: topWeight * kindMult,
          };
        })
        .filter((e) => e.weight >= cfg.relevanceThreshold);
    }

    // Single source of truth (post-Impact-3): when event-driven evidence
    // exists, derive `codeLastChangedAt` from the most recent relevant
    // RepoChangeEvent rather than from per-file `File.lastCommitDate`.
    //
    // Why: the legacy file-driven path only sees commits when the matched
    // page has explicit `DocCodeRef → File` rows AND the GitHub ingestion
    // pipeline updated `File.lastCommitDate` for that file. New pushes
    // delivered via webhook update `RepoChangeEvent` + `ChangedFileSignal`,
    // but they don't (currently) bump `File.lastCommitDate` on every
    // touched path — so the legacy `FreshnessScore.score` lagged behind
    // the new `DocFreshnessState.state`. Two tables, one job, drifting
    // outputs. The fix: prefer the event-driven date here so the legacy
    // score column reflects the same evidence as the new state column.
    //
    // Back-compat: when relevantEvents is empty (e.g. a repo whose
    // ingestion never produced events, or a spec-only match), we fall
    // through to the file-derived `codeLastChangedAt` computed above so
    // we don't silently drop existing drift signal.
    if (relevantEvents.length > 0) {
      codeLastChangedAt = relevantEvents[0]!.authoredAt;
    }

    if (match?.specId && docLastUpdatedAt) {
      const breakingTypes = [...BREAKING_SPEC_CHANGES] as readonly string[];
      const signals = await prisma.specChangeSignal.findMany({
        where: {
          specId: match.specId,
          changeType: { in: breakingTypes as never },
          event: { authoredAt: { gt: docLastUpdatedAt } },
        },
        include: { event: { select: { id: true, authoredAt: true } } },
        take: 50,
      });
      breakingSpecSignals = signals.map((s) => ({
        signalId: s.id,
        eventId: s.eventId,
        authoredAt: s.event.authoredAt,
        changeType: String(s.changeType),
        pointer: s.pointer,
      }));
    }

    // P2.9 — evergreen flag lives on the DocSource; lookup is cheap (one
     // additional indexed read per page during a job that already does
     // many). Default to false when the page has no docSource.
    let evergreen = false;
    if (page.docSourceId) {
      const docSource = await prisma.docSource.findUnique({
        where: { id: page.docSourceId },
        select: { evergreen: true },
      });
      evergreen = docSource?.evergreen ?? false;
    }

    const decision = decideFreshnessFromEvents({
      matchStatus: matchStatusForFreshness,
      hasTarget,
      lastDocUpdateAt: docLastUpdatedAt,
      relevantEvents,
      breakingSpecSignals,
      driftingMaxDays: cfg.driftingMaxDays,
      evergreen,
    });

    let previousFreshnessState: Awaited<ReturnType<typeof persistDocFreshnessFromDecision>> = null;
    let newFreshnessState: Awaited<ReturnType<typeof persistDocFreshnessFromDecision>> = null;
    if (page.docSourceId) {
      previousFreshnessState = await prisma.docFreshnessState.findUnique({
        where: { orgId_docSourceId: { orgId, docSourceId: page.docSourceId } },
      });
      newFreshnessState = await persistDocFreshnessFromDecision(prisma, {
        orgId,
        docSourceId: page.docSourceId,
        matchId: match?.id ?? null,
        decision,
      });
    }

    const previousScore = page.freshnessScores[0]?.score as FreshnessScore | undefined;
    const isDraftPage = page.status === "draft";

    if (!trusted) {
      // Untrusted non-draft: do not produce any drift signal. Drop any legacy
      // row so the dashboard cannot keep showing a stale/drifting score from
      // before review.
      //
      // Untrusted DRAFT exception: drafts are user-generated AI output — even
      // without a usable trusted match (e.g. the target repo was deleted, leaving
      // the match with repoId=null), the user must still see the doc on the
      // Freshness page so they can finish reviewing it. Emit a placeholder row
      // (score=fresh, no upstream timestamps) so the page query surfaces the
      // page; the frontend renders it as a Draft pill via isDraft, ignoring
      // the placeholder score.
      await prisma.freshnessScore.deleteMany({ where: { pageId: page.id } });
      if (isDraftPage) {
        await prisma.freshnessScore.create({
          data: {
            orgId,
            pageId: page.id,
            score: "fresh",
            staleDays: 0,
            codeLastChangedAt: null,
            docLastUpdatedAt: docLastUpdatedAt,
          },
        });
      }
      await recordSkip(
        page.docSourceId ? FreshnessSkipReason.NO_TRUSTED_MATCH : FreshnessSkipReason.NO_DOC_SOURCE,
        { pageId: page.id, docSourceId: page.docSourceId, repoId: match?.repoId ?? null },
      );
      return;
    }

    // Legacy FreshnessScore row: staleDays is driven by whichever upstream
    // changed most recently — code commit OR spec lastModifiedAt. A spec-only
    // match still drifts when the spec moves; staying on codeLastChangedAt
    // would silently mark such pages "fresh".
    const lastRelevantChangeAt =
      codeLastChangedAt && specLastChangedAt
        ? codeLastChangedAt > specLastChangedAt ? codeLastChangedAt : specLastChangedAt
        : codeLastChangedAt ?? specLastChangedAt;

    let staleDays = 0;
    let calendarScore: FreshnessScore = "fresh";
    if (lastRelevantChangeAt && docLastUpdatedAt) {
      staleDays = computeStaleDays(lastRelevantChangeAt, docLastUpdatedAt);
      calendarScore = scoreFromStaleDays(staleDays);
    }

    // The legacy `FreshnessScore.score` historically used calendar-only
    // `scoreFromStaleDays(staleDays)`. After an Apply that lied: write-back
    // bumps `confluencePage.lastUpdatedAt` to "now", so a new commit landing
    // minutes later yields `staleDays = 0` and the legacy track returns
    // `fresh` while the signal-aware `DocFreshnessState.state` correctly
    // returns `drifting`. Symmetrically the new track caps at `stale` and
    // has no `dead` bucket — at 90+ calendar-days the legacy track has
    // historically reported `dead` and the dashboard relies on it.
    //
    // Fix: take the WORSE of the two tracks. Calendar handles the very-old
    // tail (dead); new state handles the post-Apply / breaking-signal case
    // where calendar undershoots. `staleDays` stays calendar-derived for
    // tooltip-style "X days behind" surfaces.
    let score: FreshnessScore = worstScore(stateToScore(newFreshnessState?.state), calendarScore);

    // K1 — evergreen docs never drift via the legacy score path. The new
    // event-driven DocFreshnessState path already honors evergreen via
    // decideFreshnessFromEvents (line 247) so this is belt-and-suspenders
    // for any caller that bypasses the new path.
    if (evergreen) {
      score = "fresh";
      staleDays = 0;
    }

    // S2.2 — build the change-summary input from the SAME evidence the
    // freshness decision used. evidenceEventIds / evidenceSignalIds carry
    // exactly the rows that drove the state; querying by those IDs (rather
    // than re-running the relevance filter) keeps the summary and the
    // dashboard's "this is stale because…" panel pointing at one source
    // of truth, and avoids ever surfacing an event the decision considered
    // irrelevant.
    let changeSummary: string | undefined;
    const shouldSummarise = score === "stale" || score === "dead";
    if (shouldSummarise && newFreshnessState) {
      const eventIds = newFreshnessState.evidenceEventIds ?? [];
      const signalIds = newFreshnessState.evidenceSignalIds ?? [];

      const eventRows = eventIds.length > 0
        ? await prisma.repoChangeEvent.findMany({
            where: { id: { in: eventIds } },
            select: { id: true, commitHeadline: true, authorLogin: true, authoredAt: true },
            orderBy: { authoredAt: "desc" },
          })
        : [];
      const signalRows = signalIds.length > 0
        ? await prisma.specChangeSignal.findMany({
            where: { id: { in: signalIds } },
            select: { id: true, changeType: true, pointer: true, before: true, after: true },
          })
        : [];

      const eventEvidence: EventEvidence[] = eventRows.map((e) => ({
        id: e.id,
        commitHeadline: e.commitHeadline,
        authorLogin: e.authorLogin,
        authoredAt: e.authoredAt,
      }));
      const signalEvidence: SignalEvidence[] = signalRows.map((s) => ({
        id: s.id,
        changeType: String(s.changeType),
        pointer: s.pointer,
        before: s.before,
        after: s.after,
      }));

      const result = await produceSummary(
        {
          docTitle: page.title,
          freshnessState: newFreshnessState.state,
          matchStatus: match?.status ?? null,
          matchScore: match?.score ?? null,
          events: eventEvidence,
          signals: signalEvidence,
        },
        {
          // Win #15b — bind summarizer model at the DI edge via the
          // role-caller helper. produceSummary's DI signature stays
          // model-agnostic (D/I principles). Now wraps a UsageRecorder
          // closure so every call writes an AiUsageEvent row.
          callClaude: callSummarizerClaude,
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          noLLMMode: cfg.noLLMMode,
          onLLMFailure: (err) =>
            logger.warn({ err, pageId: page.id }, "Failed to generate change summary"),
        },
      );
      changeSummary = result.summary;
    }

    await prisma.freshnessScore.deleteMany({ where: { pageId: page.id } });
    await prisma.freshnessScore.create({
      data: {
        orgId,
        pageId: page.id,
        score,
        staleDays,
        codeLastChangedAt,
        docLastUpdatedAt,
        // P3.B.3 / S1.2 — relatedCommits column dropped on both FreshnessScore
        // and DocUpdateProposal. Evidence is sourced from
        // DocFreshnessState.evidenceEventIds / .evidenceSignalIds.
        // The local `relatedCommits` array is still computed above only for
        // the changeSummary LLM prompt; S2.2 will upgrade that to read real
        // commit headlines from RepoChangeEvent.commitHeadline.
        changeSummary,
      },
    });

    if (previousScore && isScoreDowngrade(previousScore, score)) {
      downgrades.push({ orgId, pageId: page.id, previousScore, newScore: score });
    }

    // T7: surface drift to humans via DocUpdateProposal. Only fires when a
    // *trusted* match transitions INTO drifting/stale — repeated computes that
    // stay in drift do not spam new proposals (maybeCreateProposal dedupes).
    //
    // S1.2 — the proposal stores `relatedEventIds` pointers (not a commit
    // snapshot). We pass the same evidenceEventIds the freshness state just
    // recorded, so both surfaces reference the same event set. UI joins the
    // IDs back to RepoChangeEvent rows at render time.
    if (newFreshnessState && match?.id && page.docSourceId) {
      const result = await maybeCreateProposal(prisma, {
        orgId,
        matchId: match.id,
        docSourceId: page.docSourceId,
        previousState: previousFreshnessState?.state ?? null,
        newState: newFreshnessState.state,
        changeSummary: changeSummary ?? null,
        relatedEventIds: newFreshnessState.evidenceEventIds ?? [],
      });
      // B5.6: the upstream guard (trusted match + persisted freshness row)
      // *should* prevent reaching maybeCreateProposal with an untrusted match,
      // but a reviewer rejecting/deferring the match between persistDocFreshness
      // and this call races the trust gate. Log it so the operator can see
      // when this happens — silent today.
      if (result.reason === "untrusted") {
        logger.warn(
          { orgId, matchId: match.id, docSourceId: page.docSourceId, pageId: page.id },
          "Drift detected on a match that became untrusted mid-compute — proposal suppressed",
        );
        await recordSkip(FreshnessSkipReason.MATCH_UNTRUSTED_MID_COMPUTE, {
          pageId: page.id,
          docSourceId: page.docSourceId,
          repoId: match.repoId ?? null,
        });
      } else if (result.reason === "no_drift") {
        await recordSkip(FreshnessSkipReason.NO_RELEVANT_EVENTS, {
          pageId: page.id,
          docSourceId: page.docSourceId,
          repoId: match.repoId ?? null,
        });
      } else if (result.reason === "no_transition") {
        await recordSkip(FreshnessSkipReason.NO_TRANSITION, {
          pageId: page.id,
          docSourceId: page.docSourceId,
          repoId: match.repoId ?? null,
        });
      } else if (result.reason === "already_open") {
        await recordSkip(FreshnessSkipReason.DEDUP_OPEN_PROPOSAL, {
          pageId: page.id,
          docSourceId: page.docSourceId,
          repoId: match.repoId ?? null,
        });
      }
      // F3 (B2) — fire the drafter when a NEW proposal was created on ANY
      // drift transition (drifting OR stale). The drafter has its own
      // abstain gates (no-consent, low-confidence, evergreen, macro-bearing,
      // oversized, budget-exhausted, invalid-output) plus a per-org Redis-
      // backed token budget cap, so enqueuing on drifting is cheap when
      // those fail and produces a suggested update when they pass.
      //
      // Two branches:
      //   A) `created` — first proposal for this drift; enqueue drafter.
      //   B) `already_open` + drifting→stale escalation — the open proposal
      //      was minted when only drifting; the page is now stale and
      //      deserves a stale-tier draft. Update triggeringState, clear
      //      the stale draft metadata, re-enqueue.
      //
      // Defensive null-check on result.created/result.existing: the
      // maybeCreateProposal contract guarantees non-null in their
      // respective reasons, but tests with unmocked
      // prisma.docUpdateProposal.create can violate that contract.
      const createdProposalId = result.reason === "created" ? result.created?.id : null;
      if (createdProposalId) {
        // Win #17 — low-signal gate. Skip the drafter enqueue when the
        // proposal would almost certainly abstain anyway, and write the
        // abstain reason directly so the UI surfaces "Drafter abstained"
        // without burning 5-30s of Claude time first.
        const lowSignal = isLowSignalProposal(relevantEvents.length, match?.score ?? null);
        if (lowSignal) {
          try {
            await prisma.docUpdateProposal.update({
              where: { id: createdProposalId },
              data: { draftError: "low-signal" },
            });
            logger.info(
              {
                orgId,
                proposalId: createdProposalId,
                events: relevantEvents.length,
                matchScore: match?.score ?? null,
              },
              "Skipping drafter enqueue — low signal (≤1 event + matchScore<50)",
            );
          } catch (err) {
            logger.warn(
              { err, orgId, proposalId: createdProposalId },
              "Failed to mark proposal as low-signal abstain",
            );
          }
        } else {
          try {
            await enqueue(
              llmQueue,
              JOBS.GENERATE_DOC_UPDATE_DRAFT,
              {
                orgId,
                proposalId: createdProposalId,
              } satisfies GenerateDocUpdateDraftPayload,
              {
                parentJob: job as Job<{ parentRequestId?: string | null }>,
                opts: {
                  jobId: deriveJobId({
                    jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
                    orgId,
                    proposalId: createdProposalId,
                  }),
                },
              },
            );
          } catch (err) {
            // BullMQ enqueue failure shouldn't fail computeFreshness — the
            // drafter is a downstream surface; the freshness state is the
            // authoritative output of this job. Log and move on.
            logger.warn(
              { err, orgId, proposalId: createdProposalId },
              "Failed to enqueue drafter — freshness state still written",
            );
          }
        }
      } else if (
        result.reason === "already_open" &&
        newFreshnessState.state === "stale" &&
        result.existing?.triggeringState === "drifting"
      ) {
        const escalatedId = result.existing.id;
        // Win #17 — apply the same low-signal gate on escalation. On
        // escalation we always clear the prior draft (the page state
        // moved drifting→stale, so the old draft is no longer valid);
        // if signals are still weak, fold the abstain reason into that
        // clear-and-reset update instead of enqueueing the drafter.
        const lowSignal = isLowSignalProposal(relevantEvents.length, match?.score ?? null);
        try {
          await prisma.docUpdateProposal.update({
            where: { id: escalatedId },
            data: {
              triggeringState: "stale",
              draftBody: null,
              draftBodyHash: null,
              draftedAt: null,
              draftError: lowSignal ? "low-signal" : null,
              draftSignalIds: [],
              draftEventIds: [],
              draftModel: null,
            },
          });
          if (lowSignal) {
            logger.info(
              {
                orgId,
                proposalId: escalatedId,
                events: relevantEvents.length,
                matchScore: match?.score ?? null,
              },
              "Skipping drafter enqueue on escalation — low signal (≤1 event + matchScore<50)",
            );
          } else {
            await enqueue(
              llmQueue,
              JOBS.GENERATE_DOC_UPDATE_DRAFT,
              {
                orgId,
                proposalId: escalatedId,
              } satisfies GenerateDocUpdateDraftPayload,
              {
                parentJob: job as Job<{ parentRequestId?: string | null }>,
                opts: {
                  jobId: deriveJobId({
                    jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
                    orgId,
                    proposalId: escalatedId,
                  }),
                },
              },
            );
          }
        } catch (err) {
          logger.warn(
            { err, orgId, proposalId: escalatedId },
            "Failed to escalate drift→stale proposal — drafter not re-fired",
          );
        }
      }
    }
  }

  for (let i = 0; i < pages.length; i += FRESHNESS_CONCURRENCY) {
    await Promise.all(pages.slice(i, i + FRESHNESS_CONCURRENCY).map(processPage));
  }

  if (downgrades.length > 0) {
    const { Queue } = await import("bullmq");
    const { config } = await import("../config.js");
    const slackQueue = new Queue("slack-alerts", {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });
    for (const d of downgrades) {
      // Content-hash dedup so re-running this nightly compute doesn't
      // spam Slack with identical alerts. Hash includes orgId so two
      // orgs with the same downgrade still alert independently.
      // d already includes orgId; hash it directly.
      const alertHash = createHash("sha256")
        .update(JSON.stringify(d))
        .digest("hex")
        .slice(0, 16);
      await enqueue(
        slackQueue,
        JOBS.SEND_SLACK_ALERT,
        { ...d, prNumber: 0, prTitle: "Nightly sync" },
        {
          parentJob: job as Job<{ parentRequestId?: string | null }>,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.SEND_SLACK_ALERT,
              orgId,
              alertHash,
            }),
          },
        },
      );
    }
    await slackQueue.close();
  }

  // B5.1: only the org-wide compute is the final stage of the sync chain
  // (ingestConfluence → linkDocsToCode → computeFreshness). A targeted
  // compute (pageIds provided — e.g. dispatched after a single match
  // edit) is a side channel; if the org is mid-sync, writing
  // syncStage="done" here would prematurely close out the in-flight
  // ingestion/linking job from the dashboard's perspective.
  //
  // P1 incremental linking (2026-05-14): when `advanceSyncStage` is true,
  // this targeted compute IS the chain's final stage — ingest dispatched
  // the refresh with an incremental pageIds filter, and we still need to
  // clear the spinner.
  if (!pageIds || advanceSyncStage) {
    await prisma.confluenceConnection.update({
      where: { orgId },
      data: { syncStage: "done", syncFinishedAt: new Date(), syncError: null },
    }).catch(() => {});
  }

  logger.info({ orgId, pageCount: pages.length, downgrades: downgrades.length, targeted: !!pageIds }, "Freshness computation complete");
}
