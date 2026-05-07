import type { Job } from "bullmq";
import { PrismaClient, type MatchStatus } from "@prisma/client";
import pino from "pino";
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
  type BreakingSpecSignalInput,
  type CommitKind,
  type ComputeFreshnessPayload,
  type FreshnessScore,
  type RelevantEventInput,
} from "@antatlas/shared";
import { callClaude, SUMMARY_SYSTEM_PROMPT } from "../integrations/claude.client.js";

const prisma = new PrismaClient();
const logger = pino({ name: "computeFreshness" });

export async function process(job: Job<ComputeFreshnessPayload>) {
  try {
    return await runCompute(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // B5.1: mirror the success-path gate — a targeted compute (pageIds present)
    // must not stamp syncStage on the connection, regardless of outcome.
    if (!job.data.pageIds) {
      await prisma.confluenceConnection.update({
        where: { orgId: job.data.orgId },
        data: { syncStage: "done", syncFinishedAt: new Date(), syncError: message },
      }).catch(() => {});
    }
    throw err;
  }
}

async function runCompute(job: Job<ComputeFreshnessPayload>) {
  const { orgId, pageIds } = job.data;
  logger.info({ orgId }, "Starting freshness computation");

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
    const match = page.docSourceId
      ? await prisma.docCodeMatch.findFirst({
          where: { orgId, docSourceId: page.docSourceId },
          select: { id: true, status: true, repoId: true, specId: true },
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
    let score: FreshnessScore = "fresh";
    if (lastRelevantChangeAt && docLastUpdatedAt) {
      staleDays = computeStaleDays(lastRelevantChangeAt, docLastUpdatedAt);
      score = scoreFromStaleDays(staleDays);
    }

    type CommitRecord = { sha: string; message: string; author: string; date: string; repoName: string };
    const relatedCommits: CommitRecord[] = [];
    if (docLastUpdatedAt) {
      for (const file of linkedFiles) {
        if (file.lastCommitDate && file.lastCommitDate > docLastUpdatedAt && file.lastCommitSha) {
          relatedCommits.push({
            sha: file.lastCommitSha,
            message: "(see GitHub for message)",
            author: file.lastCommitAuthor ?? "unknown",
            date: file.lastCommitDate.toISOString(),
            repoName: file.repo.name,
          });
        }
      }
    }

    let changeSummary: string | undefined;
    // P2.10 — skip the LLM-generated summary when the org has opted out of
    // LLM features. Freshness state itself is unaffected (state is computed
    // deterministically); only the human-readable summary text is missing.
    if ((score === "stale" || score === "dead") && relatedCommits.length > 0 && !cfg.noLLMMode) {
      try {
        const commitLines = relatedCommits
          .slice(0, 10)
          .map((c) => `- ${c.sha.slice(0, 7)}: changes by ${c.author} on ${c.date.slice(0, 10)} (${c.repoName})`)
          .join("\n");
        changeSummary = await callClaude(
          SUMMARY_SYSTEM_PROMPT,
          `DOCUMENTATION PAGE: "${page.title}"\nCOMMITS SINCE DOC WAS LAST UPDATED:\n${commitLines}`,
        );
      } catch (err) {
        logger.warn({ err, pageId: page.id }, "Failed to generate change summary");
      }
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
        // P3.B.3 — relatedCommits column dropped. Evidence is now sourced
        // from DocFreshnessState.evidenceEventIds / .evidenceSignalIds.
        // The local `relatedCommits` array is still computed below for the
        // Claude change-summary prompt and the DocUpdateProposal snapshot
        // (separate table, different cleanup decision).
        changeSummary,
      },
    });

    if (previousScore && isScoreDowngrade(previousScore, score)) {
      downgrades.push({ orgId, pageId: page.id, previousScore, newScore: score });
    }

    // T7: surface drift to humans via DocUpdateProposal. Only fires when a
    // *trusted* match transitions INTO drifting/stale — repeated computes that
    // stay in drift do not spam new proposals (maybeCreateProposal dedupes).
    if (newFreshnessState && match?.id && page.docSourceId) {
      const result = await maybeCreateProposal(prisma, {
        orgId,
        matchId: match.id,
        docSourceId: page.docSourceId,
        previousState: previousFreshnessState?.state ?? null,
        newState: newFreshnessState.state,
        changeSummary: changeSummary ?? null,
        relatedCommits,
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
      await slackQueue.add(JOBS.SEND_SLACK_ALERT, {
        ...d,
        prNumber: 0,
        prTitle: "Nightly sync",
      });
    }
    await slackQueue.close();
  }

  // B5.1: only the org-wide compute is the final stage of the sync chain
  // (ingestConfluence → linkDocsToCode → computeFreshness). A targeted compute
  // (pageIds provided — e.g. dispatched after a single match edit) is a side
  // channel; if the org is mid-sync, writing syncStage="done" here would
  // prematurely close out the in-flight ingestion/linking job from the
  // dashboard's perspective.
  if (!pageIds) {
    await prisma.confluenceConnection.update({
      where: { orgId },
      data: { syncStage: "done", syncFinishedAt: new Date(), syncError: null },
    }).catch(() => {});
  }

  logger.info({ orgId, pageCount: pages.length, downgrades: downgrades.length, targeted: !!pageIds }, "Freshness computation complete");
}
