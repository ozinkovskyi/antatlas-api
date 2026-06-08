import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  decide,
  resolveFreshnessConfig,
  stripCodeFences,
  enqueue,
  deriveJobId,
  LinkDocsToCodePayloadSchema,
  type LinkDocsToCodePayload,
} from "@antatlas/shared";
import { LINKING_SYSTEM_PROMPT, makeRoleCaller } from "../integrations/claude.client.js";
import { PrismaUsageRecorder } from "../integrations/metered.js";
import { getValidToken, getPageContent } from "../integrations/confluence.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { collectDeterministicSignals, collectSpecSignals, llmLinksToSignalsWithDrops, type LLMLink, type SignalForPersistence, type SpecForCollect } from "../matching/collectSignals.js";
import { persistMatchDecision } from "../matching/persistMatchDecision.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";
import { refreshLifecycle } from "../lib/refreshLifecycle.js";
import { wrapWithLifecycle } from "../lib/wrapWithLifecycle.js";

const LINK_CONCURRENCY = 3;

const prisma = new PrismaClient();
const logger = baseLogger("linkDocsToCode");

export async function process(job: Job<LinkDocsToCodePayload>) {
  // ATL-058 — defensive safety net. If the handler throws AFTER the
  // refresh chain claimed the sync_jobs row (parentSyncJobId in payload),
  // wrapWithLifecycle catches the throw and calls finish(failed) so the
  // UI doesn't see a row stuck at status='active' forever. Side-channel
  // runs (no parentSyncJobId — webhook edit, single-doc relink) skip the
  // bookkeeping entirely.
  //
  // ATL-016 — validate payload shape at the consumer entry. Done inside
  // the wrapper so a ZodError thrown here is still bookkept on the chain
  // row when applicable.
  LinkDocsToCodePayloadSchema.parse(job.data);
  return await wrapWithLifecycle(job, () => runLink(job));
}

async function runLink(job: Job<LinkDocsToCodePayload>) {
  const logger = sharedLogger("linkDocsToCode", job);
  const { orgId, pageIds, parentSyncJobId } = job.data;
  // ATL-058 — chain-membership marker. Pre-ATL-058 this was
  // `!pageIds || advanceSyncStage` against `ConfluenceConnection.syncStage`;
  // post-ATL-058 the canonical signal is `parentSyncJobId` presence,
  // matching the wrapWithLifecycle contract. Side-channel relinks
  // (webhook edit, single-doc force-relink script) omit the field and
  // therefore skip every lifecycle write below.
  const isRefreshChain = parentSyncJobId != null;
  logger.info({ orgId, targeted: !!pageIds, isRefreshChain }, "Starting doc-code linking");

  const callLinkerClaude = makeRoleCaller("linker", {
    orgId,
    recorder: new PrismaUsageRecorder(prisma),
    jobId: job.id,
  });

  // P1 cancel (2026-05-14): only refresh-chain runs participate in
  // cooperative cancellation. Side-channel links (no parentSyncJobId)
  // ignore the cancel signal because they're not part of the refresh's
  // user-visible chain.
  //
  // ATL-058: read the cancel signal from SyncJob.cancelRequestedAt
  // (RefreshLifecycle's owned row) rather than the soon-to-be-dropped
  // ConfluenceConnection.syncCancelRequestedAt column. The check is
  // fault-tolerant: a failing findUnique falls through to the normal
  // compute path rather than throwing.
  if (isRefreshChain && parentSyncJobId) {
    let row: { cancelRequestedAt: Date | null } | null = null;
    try {
      row = await prisma.syncJob.findUnique({
        where: { id: parentSyncJobId },
        select: { cancelRequestedAt: true },
      });
    } catch {
      row = null;
    }
    if (row?.cancelRequestedAt != null) {
      await refreshLifecycle.finish(parentSyncJobId, "cancelled");
      logger.info({ orgId, parentSyncJobId }, "linkDocsToCode cancelled by user — skipping link stage");
      return;
    }
  }

  // P2.10 — read org settings up front to gate the LLM fall-through.
  // noLLMMode keeps deterministic linking unchanged; only the LLM
  // assistance for low-coverage pages is suppressed.
  const orgSettings = await prisma.organizationSettings.findUnique({ where: { orgId } });
  const cfg = resolveFreshnessConfig(orgSettings);

  const repos = await prisma.repository.findMany({
    where: { orgId },
    include: { files: { select: { id: true, path: true } } },
  });

  // Specs are loaded once for the org and reused across pages. Failures here
  // are non-fatal: spec signals are additive — without them deterministic
  // repo signals still drive matching exactly as before.
  const specRows = await prisma.spec.findMany({
    where: { orgId },
    select: { id: true, title: true, summary: true },
  });
  const specs: SpecForCollect[] = specRows.map((row) => {
    const s = (row.summary as Record<string, unknown> | null) ?? {};
    return {
      id: row.id,
      title: row.title,
      endpoints: Array.isArray(s.endpoints) ? (s.endpoints as string[]) : [],
      schemas: Array.isArray(s.schemas) ? (s.schemas as string[]) : [],
      operationIds: Array.isArray(s.operationIds) ? (s.operationIds as string[]) : [],
    };
  });

  const fileByKey = new Map<string, { id: string; repoId: string }>();
  for (const repo of repos) {
    for (const file of repo.files) {
      fileByKey.set(`${repo.id}:${file.path}`, { id: file.id, repoId: repo.id });
    }
  }

  const pages = await prisma.confluencePage.findMany({
    where: {
      space: { orgId },
      ...(pageIds ? { id: { in: pageIds } } : {}),
    },
    select: {
      id: true,
      confluencePageId: true,
      title: true,
      docSourceId: true,
      // Win #13 — contentHash gate. When `lastLinkedAtContentHash`
      // matches `contentHash`, the page hasn't moved since our last
      // linking pass and the LLM matcher + writeLegacyRefs +
      // persistMatchDecision would just re-derive the same signals.
      contentHash: true,
      lastLinkedAtContentHash: true,
      space: { select: { key: true } },
    },
  });

  logger.info({ pageCount: pages.length }, "Processing pages for linking");

  // Per-job telemetry. Answers the recurring question "why didn't this
  // re-sync incur any AI cost?" — the breakdown shows where each page
  // exited the pipeline (Win #13 hash skip vs strong deterministic
  // match vs LLM-invoked vs LLM-failed). Logged once at the end of the
  // run alongside "Doc-code linking complete". Re-syncs over a stable
  // Confluence corpus are dominated by `skippedHashUnchanged`.
  const stats = {
    skippedHashUnchanged: 0,    // Win #13 — contentHash matches prior link
    skippedNoDocSource: 0,      // page lacks docSourceId — engine pipeline skipped
    strongDeterministic: 0,     // distinctRepoCount >= 2 → LLM bypassed
    llmInvoked: 0,              // distinctRepoCount < 2 → Claude called
    llmSucceeded: 0,
    llmFailed: 0,
    processed: 0,               // pages that fully ran writeLegacyRefs + decision
  };

  // Legacy DocCodeRef rows are replaced per-page inside writeLegacyRefs() in a
  // single transaction. We deliberately do NOT bulk-deleteMany up-front: a
  // concurrent computeFreshness reader would otherwise observe an empty-refs
  // window and emit a false "fresh" snapshot before re-link finishes (audit C7).

  // P2.1 — page bodies are never cached. Every linking pass fetches the body
  // ephemerally through withEphemeralFetch, runs the matcher, then drops the
  // string. One token is acquired up front for the whole batch.
  let confluenceToken: string | null = null;
  let cloudId: string | null = null;
  if (pages.length > 0) {
    try {
      const conn = await getValidToken(orgId);
      confluenceToken = conn.token;
      cloudId = conn.cloudId;
    } catch (err) {
      logger.warn({ err }, "Failed to acquire Confluence token; falling back to title-only matching");
    }
  }

  async function processPage(page: (typeof pages)[0]): Promise<void> {
    // GitHub-sync speedup #13 — skip pages whose content hasn't moved
    // since the last successful linking pass. The LLM matcher, the
    // deterministic-signal collector, and the legacy DocCodeRef writer
    // all derive from the page's title + body — if the contentHash
    // matches what we linked against last time, every output would be
    // identical. Closes the dominant re-run cost for linkDocsToCode
    // (LLM per page × 5-10s each). Pages reached via the `pageIds`
    // filter (P1 incremental) naturally bypass this skip because
    // ingestConfluence only included them BECAUSE their contentHash
    // moved — so contentHash !== lastLinkedAtContentHash and we proceed.
    if (
      page.contentHash &&
      page.contentHash === page.lastLinkedAtContentHash
    ) {
      stats.skippedHashUnchanged += 1;
      return;
    }

    let content = "";
    if (confluenceToken && cloudId) {
      try {
        content = await withEphemeralFetch(
          {
            orgId,
            jobId: String(job.id ?? ""),
            jobName: JOBS.LINK_DOCS_TO_CODE,
            provider: "confluence",
            resource: page.confluencePageId,
          },
          () => getPageContent(cloudId!, page.confluencePageId, confluenceToken!),
          (raw) => raw ?? "",
        );
      } catch {
        content = "";
      }
    }
    if (!content) content = page.title;

    const deterministic = collectDeterministicSignals({
      pageTitle: page.title,
      pageContent: content,
      spaceKey: page.space.key,
      repos,
    });

    const specSignals = collectSpecSignals(content, specs);

    let llmSignals: SignalForPersistence[] = [];
    const distinctRepoCount = new Set(deterministic.map((s) => s.repoId).filter(Boolean)).size;
    if (distinctRepoCount >= 2) {
      stats.strongDeterministic += 1;
    }
    if (distinctRepoCount < 2 && !cfg.noLLMMode) {
      stats.llmInvoked += 1;
      try {
        const repoSummary = repos.map((r) => ({
          name: r.name,
          topLevelDirs: ["src", "lib", "pkg", "cmd", "internal", "services", "handlers"],
        }));
        const userMessage = `
PAGE TITLE: ${page.title}
PAGE CONTENT (first 3000 chars):
${content.substring(0, 3000)}

REPOSITORIES AND THEIR TOP-LEVEL STRUCTURE:
${repoSummary.map((r) => `- ${r.name}: ${r.topLevelDirs.join(", ")}`).join("\n")}
`;
        const llmResponse = await callLinkerClaude(LINKING_SYSTEM_PROMPT, userMessage);
        // J2 — Claude sometimes wraps JSON in markdown fences (```json ... ```)
        // even when the system prompt asks for raw JSON. JSON.parse on the
        // wrapper throws and the page is silently skipped. Strip defensively.
        const parsed = JSON.parse(stripCodeFences(llmResponse)) as { links: LLMLink[] };
        const result = llmLinksToSignalsWithDrops(parsed.links, repos);
        llmSignals = result.signals;
        if (result.droppedRepoNames.length > 0) {
          logger.warn(
            { pageId: page.id, droppedRepoNames: result.droppedRepoNames, count: result.droppedRepoNames.length },
            "LLM returned repo names not in our repository set — dropped",
          );
        }
        stats.llmSucceeded += 1;
      } catch (err) {
        stats.llmFailed += 1;
        logger.warn({ err, pageId: page.id }, "LLM linking failed, skipping");
      }
    }

    const allSignals = [...deterministic, ...specSignals, ...llmSignals];

    // Back-compat: continue writing DocCodeRef rows so existing consumers keep working
    // (computeFreshness, buildArchitecture, freshness route, processWebhook).
    // The new pipeline below is the source of truth for status; DocCodeRef is evidence-only legacy.
    await writeLegacyRefs(page.id, deterministic, llmSignals, fileByKey);

    // New pipeline — only runs when the page has a docSource (Confluence ingest backfills this).
    if (!page.docSourceId) {
      stats.skippedNoDocSource += 1;
      logger.warn({ pageId: page.id }, "Page has no docSource — skipping engine pipeline");
      return;
    }

    stats.processed += 1;
    const decision = decide(allSignals);
    await persistMatchDecision(prisma, {
      orgId,
      docSourceId: page.docSourceId,
      signals: allSignals,
      decision,
    });

    // Win #13 — record the contentHash we just linked against. Written
    // at the END so a mid-page crash leaves the prior value intact and
    // the next run re-links. Guard the null case (defensive — a page
    // ingested via a path that didn't set contentHash yet shouldn't get
    // null written over null).
    if (page.contentHash) {
      await prisma.confluencePage.update({
        where: { id: page.id },
        data: { lastLinkedAtContentHash: page.contentHash },
      });
    }
  }

  for (let i = 0; i < pages.length; i += LINK_CONCURRENCY) {
    await Promise.all(pages.slice(i, i + LINK_CONCURRENCY).map(processPage));
  }

  // ATL-058: only a refresh-chain run advances sync_jobs.stage. A
  // side-channel relink (no parentSyncJobId — webhook edit, single-doc
  // relink) is incremental and must not touch the refresh row at all.
  // The orphan-DocCodeRef reaper below was historically gated on the
  // same condition because flipping to syncStage="computing" was the
  // observable side effect; we keep the gate so its 7-day window only
  // sweeps during a refresh (not during high-frequency webhook traffic).
  if (isRefreshChain && parentSyncJobId) {
    // B5.10: reap orphan DocCodeRef rows whose file vanished from the tree
    // (ingestRepos pruning nulls fileId via ON DELETE SET NULL). Only path-
    // shaped refs are affected — service_name/codeowners/llm_inferred refer
    // to logical names, not paths. The 7-day age guard avoids racing with
    // the per-page delete→createMany window inside writeLegacyRefs(): a
    // freshly inserted row never matches, so an in-flight relink for the
    // same orgId can't lose its just-written refs to this reaper.
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const orphanCutoff = new Date(Date.now() - SEVEN_DAYS_MS);
    const reaped = await prisma.docCodeRef.deleteMany({
      where: {
        page: { space: { orgId } },
        fileId: null,
        refType: { in: ["file_path", "github_url"] },
        createdAt: { lt: orphanCutoff },
      },
    });
    if (reaped.count > 0) {
      logger.info({ orgId, orphanCount: reaped.count }, "Reaped stale orphan DocCodeRef rows");
    }

    await refreshLifecycle.advance(parentSyncJobId, "computing");
  }

  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const freshnessQueue = new Queue("freshness-computation", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  // Forward pageIds so a side-channel link drives a side-channel compute and
  // both stay targeted end-to-end (otherwise computeFreshness would run org-
  // wide and the chain-membership gate would no longer apply).
  // Forward parentSyncJobId so the downstream computeFreshness can finish()
  // the chain via the same sync_jobs row.
  const computePayload: { orgId: string; pageIds?: string[]; parentSyncJobId?: string } = pageIds
    ? { orgId, pageIds, ...(parentSyncJobId ? { parentSyncJobId } : {}) }
    : { orgId, ...(parentSyncJobId ? { parentSyncJobId } : {}) };
  await enqueue(freshnessQueue, JOBS.COMPUTE_FRESHNESS, computePayload, {
    parentJob: job as Job<{ parentRequestId?: string | null }>,
    opts: {
      jobId: deriveJobId({
        jobName: JOBS.COMPUTE_FRESHNESS,
        orgId,
        triggerJobId: job.id ?? `linkDocsToCode:${orgId}`,
      }),
    },
  });
  await freshnessQueue.close();

  logger.info(
    { orgId, targeted: !!pageIds, stats },
    "Doc-code linking complete",
  );
}

interface LegacyRefRow {
  pageId: string;
  fileId: string | null;
  repoId: string;
  refType: string;
  refValue: string;
  confidence: number;
}

async function writeLegacyRefs(
  pageId: string,
  deterministic: ReadonlyArray<SignalForPersistence>,
  llmSignals: ReadonlyArray<SignalForPersistence>,
  fileByKey: Map<string, { id: string; repoId: string }>,
): Promise<void> {
  const rows: LegacyRefRow[] = [];

  for (const sig of deterministic) {
    if (!sig.repoId) continue;
    const refType = legacyRefType(sig.type);
    const fileRef = sig.type === "file_path"
      ? fileByKey.get(`${sig.repoId}:${sig.value ?? ""}`)
      : null;
    rows.push({
      pageId,
      fileId: fileRef?.id ?? null,
      repoId: sig.repoId,
      refType,
      refValue: sig.value ?? "",
      confidence: sig.weight,
    });
  }
  for (const sig of llmSignals) {
    if (!sig.repoId) continue;
    rows.push({
      pageId,
      fileId: null,
      repoId: sig.repoId,
      refType: "llm_inferred",
      refValue: sig.value ?? "",
      confidence: sig.weight,
    });
  }

  // Single transaction: a concurrent reader of DocCodeRef for this pageId
  // sees either the old or the new ref set, never the empty in-between.
  // Preserves refType="generated" rows — generateDocs owns those.
  await prisma.$transaction(async (tx) => {
    await tx.docCodeRef.deleteMany({
      where: { pageId, refType: { not: "generated" } },
    });
    if (rows.length > 0) {
      await tx.docCodeRef.createMany({ data: rows, skipDuplicates: true });
    }
  });
}

function legacyRefType(type: SignalForPersistence["type"]): string {
  switch (type) {
    case "repo_url":
      return "github_url";
    case "file_path":
      return "file_path";
    case "repo_name":
    case "service_name":
      return "service_name";
    case "codeowners":
      return "codeowners";
    default:
      return "evidence";
  }
}

