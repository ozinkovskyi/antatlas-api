import type { Job } from "bullmq";
import { PrismaClient, Prisma } from "@prisma/client";
import {
  JOBS,
  decide,
  extractStructuralFingerprint,
  enqueue,
  deriveJobId,
  IngestConfluencePayloadSchema,
  type IngestConfluencePayload,
  type ConfluencePage as ConfluencePageMeta,
  type ConfluenceSpace as ConfluenceSpaceMeta,
} from "@antatlas/shared";
import { getValidToken, listSpaces, listPages, getPageContent } from "../integrations/confluence.client.js";
import { mapConfluencePageToDocSource } from "../integrations/docSource.mapper.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { persistMatchDecision } from "../matching/persistMatchDecision.js";
import { createHash } from "node:crypto";
import { baseLogger, sharedLogger } from "../lib/logger.js";
import { refreshLifecycle } from "../lib/refreshLifecycle.js";
import { wrapWithLifecycle } from "../lib/wrapWithLifecycle.js";

const prisma = new PrismaClient();
const logger = baseLogger("ingestConfluence");

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

// P2.1 — what we keep about a page after the body has been dropped.
// Computed inside the withEphemeralFetch processor so the raw string never
// escapes the stack frame.
interface PageDigest {
  contentHash: string;
  fingerprint: ReturnType<typeof extractStructuralFingerprint>;
}

// Structured per-page warnings collected during a sync. Pre-ATL-058 these
// persisted to ConfluenceConnection.syncErrorSummary so the frontend toast
// could say "Refresh completed with N warnings". ATL-058 drops that column
// (narrow-scope decision — the warnings UI degrades gracefully), but the
// in-memory collection is still useful: it gives the logger a single shaped
// summary at the end of the run, and earlier code paths that pushed entries
// continue to compile unchanged.
type PartialError =
  | { kind: "space_list_pages"; spaceKey: string; spaceId: string; message: string }
  | { kind: "page_content_fetch"; pageId: string; spaceKey: string; message: string };

export async function process(job: Job<IngestConfluencePayload>): Promise<unknown> {
  // ATL-057 — defensive safety net. If the handler throws AFTER the
  // API-side RefreshLifecycle.start() created the sync_jobs row,
  // wrapWithLifecycle catches the throw and calls finish(failed) so
  // the UI doesn't see a row stuck at status='active' forever.
  // Side-channel runs (no syncJobId in payload) skip the bookkeeping.
  return await wrapWithLifecycle(job, () => processImpl(job));
}

async function processImpl(job: Job<IngestConfluencePayload>) {
  const logger = sharedLogger("ingestConfluence", job);
  // ATL-016 — validate payload shape at the consumer entry.
  IngestConfluencePayloadSchema.parse(job.data);
  const { orgId, syncJobId } = job.data;
  logger.info({ orgId, syncJobId }, "Starting Confluence ingestion");

  // Owned by `processImpl` (not `runIngest`) so it survives across the
  // try/catch boundary inside runIngest — earlier-collected warnings are
  // still in scope for the end-of-run summary log even when a later phase
  // throws. The persistence side-channel (syncErrorSummary) went away in
  // ATL-058; we keep the in-memory list for logging only.
  const partialErrors: PartialError[] = [];

  // ATL-058 — enter `ingesting` on the RefreshLifecycle row. Side-channel
  // runs (no syncJobId in payload) skip the bookkeeping; the row is owned
  // by the API-side RefreshLifecycle.start() and is the only writer for
  // refresh-chain state. Errors flow up to `wrapWithLifecycle`, which
  // calls `refreshLifecycle.finish(syncJobId, "failed", message)` on
  // any uncaught throw — no manual catch-block bookkeeping needed.
  if (syncJobId) {
    await refreshLifecycle.advance(syncJobId, "ingesting");
  }

  return await runIngest(job, partialErrors);
}

async function runIngest(job: Job<IngestConfluencePayload>, partialErrors: PartialError[]) {
  const logger = sharedLogger("ingestConfluence", job);
  const { orgId, syncJobId } = job.data;
  const isRefreshChain = syncJobId != null;
  // P1 incremental linking (2026-05-14): collect the local DB ids of pages
  // whose `contentHash` changed during this ingest (or are brand new). The
  // downstream `LINK_DOCS_TO_CODE` job will be scoped to these pages only,
  // so a 1000-page org doesn't re-run deterministic + LLM linking for
  // every page on every refresh. An empty set short-circuits the chain
  // to `done` without enqueueing link/compute at all.
  const changedDbPageIds: string[] = [];

  // P1 progress + cancel (2026-05-14): cancellation is cooperative —
  // we read the cancel signal at chunk boundaries inside the ingest
  // loop. The in-flight chunk completes (no half-state corrupt), then
  // we bail BEFORE starting the next chunk.
  //
  // ATL-058: read from `SyncJob.cancelRequestedAt` (RefreshLifecycle's
  // owned row) rather than the dropped `ConfluenceConnection.syncCancelRequestedAt`
  // column. Only refresh-chain runs (syncJobId in payload) consult the
  // signal — side-channel ingests are not user-cancellable.
  async function isCancelRequested(): Promise<boolean> {
    if (!isRefreshChain || !syncJobId) return false;
    // Fault-tolerant: a failing findUnique (typical in unit tests without
    // a fully-mocked prisma) is treated as "no cancel" so the chain
    // continues. In prod, a hard DB failure here would mean we miss a
    // cancel — acceptable trade-off versus aborting an in-flight ingest
    // on a transient query error.
    try {
      const row = await prisma.syncJob.findUnique({
        where: { id: syncJobId },
        select: { cancelRequestedAt: true },
      });
      return row?.cancelRequestedAt != null;
    } catch {
      return false;
    }
  }
  async function recordCancelled(): Promise<void> {
    if (isRefreshChain && syncJobId) {
      await refreshLifecycle.finish(syncJobId, "cancelled");
    }
    logger.info({ orgId, partialErrorCount: partialErrors.length }, "Confluence ingestion cancelled by user");
  }
  const { token, cloudId, siteUrl } = await getValidToken(orgId);
  const spaces = await listSpaces(cloudId, token);
  logger.info({ orgId, spaceCount: spaces.length }, "Fetched Confluence spaces");

  // Phase 1: list pages per space so reconciliation has the full upstream
  // picture before any writes. A page moved from space X → Y disappears from
  // listPages(X) and appears in listPages(Y); we need both sides to decide
  // what to delete locally. Skipping list errors per-space (same as before)
  // — we then exclude that space from reconciliation so a transient API
  // hiccup never deletes its local rows.
  //
  // Parallelization: each `listPages` call is independent (read-only, per-
  // space, no shared state). We process spaces in chunks of
  // `LIST_PAGES_CONCURRENCY` (capped to stay well within Atlassian's
  // documented ~600 req/min Confluence Cloud limit). Per-space try/catch
  // is preserved — a single space failure stays scoped to that space.
  // Phase 3 (upserts + content fetch) intentionally remains sequential
  // across spaces because its inner page loop already does Promise.all
  // with concurrency=5 — going broader would multiply in-flight content
  // fetches and risk rate-limit storms.
  const pagesBySpaceId = new Map<string, ConfluencePageMeta[]>();
  const listFailedSpaceIds = new Set<string>();
  const LIST_PAGES_CONCURRENCY = 5;
  for (let i = 0; i < spaces.length; i += LIST_PAGES_CONCURRENCY) {
    const chunk = spaces.slice(i, i + LIST_PAGES_CONCURRENCY);
    await Promise.all(
      chunk.map(async (space) => {
        try {
          const pages = await listPages(cloudId, space.id, token);
          pagesBySpaceId.set(space.id, pages);
        } catch (err) {
          logger.error({ err, spaceKey: space.key }, "Failed to list pages, skipping space");
          listFailedSpaceIds.add(space.id);
          partialErrors.push({
            kind: "space_list_pages",
            spaceId: space.id,
            spaceKey: space.key,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  if (await isCancelRequested()) {
    await recordCancelled();
    return;
  }

  // Phase 2: reconcile deletions + moves before any upserts. Critical for
  // the move case: ConfluencePage.docSourceId is @unique, so the new row in
  // space Y cannot claim the docSourceId until the old row in space X
  // releases it. Doing the cleanup here also handles space deletions and
  // page deletions atomically.
  await reconcileDeletions({ orgId, spaces, pagesBySpaceId, listFailedSpaceIds });

  // P1 progress (2026-05-14): publish total page count up front so the UI
  // can render "Ingesting 0/N" immediately instead of guessing. The total
  // counts only pages from spaces whose listPages succeeded — failed
  // spaces don't contribute to either total or processed. The update is
  // best-effort: a missing row (sync claim deleted mid-flight) silently
  // no-ops rather than crashing the ingest.
  const totalPages = Array.from(pagesBySpaceId.values()).reduce((sum, ps) => sum + ps.length, 0);
  await prisma.confluenceConnection
    .update({
      where: { orgId },
      data: { syncPageTotal: totalPages, syncPageProcessed: 0 },
    })
    .catch(() => {});
  let processedPages = 0;

  for (const space of spaces) {
    if (await isCancelRequested()) {
      await recordCancelled();
      return;
    }
    const dbSpace = await prisma.confluenceSpace.upsert({
      where: { orgId_confluenceSpaceId: { orgId, confluenceSpaceId: space.id } },
      create: { orgId, confluenceSpaceId: space.id, key: space.key, name: space.name, type: space.type },
      // `key` can change when an admin renames the space slug. Without
      // updating it, local rows drift from Confluence and any spaceKey-
      // filtered query (freshness pages, coverage gaps) silently misses.
      update: { key: space.key, name: space.name, type: space.type },
    });

    const pages = pagesBySpaceId.get(space.id);
    if (!pages) continue; // listPages failed for this space; already logged

    logger.info({ spaceKey: space.key, pageCount: pages.length }, "Upserting pages");

    // Load existing hashes + last-known versions to skip re-fetching content for unchanged pages
    const existingPages = await prisma.confluencePage.findMany({
      where: { spaceId: dbSpace.id },
      select: { confluencePageId: true, contentHash: true, lastUpdatedAt: true },
    });
    const existingMeta = new Map(
      existingPages.map((p) => [p.confluencePageId, { contentHash: p.contentHash, lastUpdatedAt: p.lastUpdatedAt }]),
    );

    // Fetch content for all pages in parallel (up to 5 at a time) — skip if hash unchanged
    const CONCURRENCY = 5;
    for (let i = 0; i < pages.length; i += CONCURRENCY) {
      const chunk = pages.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (page) => {
          const lastUpdatedAt = page.version.createdAt ? new Date(page.version.createdAt) : undefined;

          // Only fetch full content if the page is new or the upstream version
          // is strictly newer than what we last stored. Comparing against
          // new Date(0) (the previous behavior) was always true and forced a
          // fetch on every run — the contentHash check below caught the DB
          // write but we still burned API quota.
          const existing = existingMeta.get(page.id);
          const isNew = existing === undefined;
          const versionChanged =
            !!lastUpdatedAt && (!existing?.lastUpdatedAt || lastUpdatedAt > existing.lastUpdatedAt);
          const existingHash = existing?.contentHash;

          // P2.1 — fetch raw body ephemerally, compute fingerprint+hash inside
          // the processor, drop the raw string at stack-frame exit. We keep
          // the fingerprint and hash; the body itself is never persisted.
          let digest: PageDigest | null = null;
          if (isNew || versionChanged) {
            try {
              digest = await withEphemeralFetch(
                {
                  orgId,
                  jobId: String(job.id ?? ""),
                  jobName: JOBS.INGEST_CONFLUENCE,
                  provider: "confluence",
                  resource: page.id,
                },
                () => getPageContent(cloudId, page.id, token),
                (raw): PageDigest | null => {
                  if (!raw) return null;
                  return {
                    contentHash: hashContent(raw),
                    fingerprint: extractStructuralFingerprint(raw),
                  };
                },
              );
              // Skip DB write if content identical (same hash)
              if (digest && !isNew && digest.contentHash === existingHash) {
                digest = null;
              }
            } catch (err) {
              logger.warn({ err, pageId: page.id }, "Failed to fetch page content, skipping");
              partialErrors.push({
                kind: "page_content_fetch",
                pageId: page.id,
                spaceKey: space.key,
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }

          const fingerprintInput = digest
            ? (digest.fingerprint as unknown as Prisma.InputJsonValue)
            : undefined;
          // A page is "changed" (worth re-linking) when it's brand-new
          // OR its content hash changed this run. `digest !== null` after
          // the existing-hash short-circuit at line 210-212 means a real
          // content change. Track BEFORE the upsert so a same-iteration
          // error path doesn't leave a partial entry — but only push
          // after the upsert succeeds so we don't reference a DB id that
          // doesn't exist.
          const pageIsChanged = isNew || digest !== null;
          // 2026-05-21 — monotonic lastUpdatedAt update. Previously
          // unconditional, which let Confluence's `version.createdAt`
          // walk backwards over a recently-bumped local value (from a
          // mark-updated click or a writeback's after-publish bump
          // that landed BEFORE Confluence's ingest of the new version).
          // Now: only write lastUpdatedAt when Confluence's value is
          // strictly newer than what we have. `versionChanged` (line
          // ~252) already encodes exactly this condition.
          //
          // Side-effect: admin reverts in Confluence still propagate
          // because Confluence stamps the revert as a NEW revision
          // (newer version.createdAt). The only thing this guard
          // prevents is regression to a value we already know is
          // stale relative to local state.
          const lastUpdatedAtUpdate =
            versionChanged && lastUpdatedAt ? { lastUpdatedAt } : {};
          const dbPage = await prisma.confluencePage.upsert({
            where: { spaceId_confluencePageId: { spaceId: dbSpace.id, confluencePageId: page.id } },
            create: {
              spaceId: dbSpace.id,
              confluencePageId: page.id,
              title: page.title,
              contentHash: digest?.contentHash,
              structuralFingerprint: fingerprintInput,
              lastUpdatedAt,
              parentPageId: page.parentId,
              status: page.status,
            },
            update: {
              title: page.title,
              ...lastUpdatedAtUpdate,
              parentPageId: page.parentId,
              status: page.status,
              ...(digest
                ? { contentHash: digest.contentHash, structuralFingerprint: fingerprintInput! }
                : {}),
            },
          });

          const docSourceInput = mapConfluencePageToDocSource({
            orgId,
            siteUrl,
            space,
            page,
            contentHash: dbPage.contentHash ?? null,
          });
          const docSource = await prisma.docSource.upsert({
            where: {
              orgId_provider_externalId: {
                orgId: docSourceInput.orgId,
                provider: docSourceInput.provider,
                externalId: docSourceInput.externalId,
              },
            },
            create: docSourceInput,
            update: {
              title: docSourceInput.title,
              url: docSourceInput.url,
              spaceId: docSourceInput.spaceId,
              spaceName: docSourceInput.spaceName,
              contentHash: docSourceInput.contentHash,
              lastModifiedAt: docSourceInput.lastModifiedAt,
              lastSyncedAt: docSourceInput.lastSyncedAt,
            },
          });
          if (dbPage.docSourceId !== docSource.id) {
            await prisma.confluencePage.update({
              where: { id: dbPage.id },
              data: { docSourceId: docSource.id },
            });
          }
          if (pageIsChanged) {
            changedDbPageIds.push(dbPage.id);
          }
        }),
      );
      // P1 progress (2026-05-14): bump after each chunk completes. We
      // accept that the DB-write surge isn't free (~1 row update per
      // CONCURRENCY=5 pages), but the bound is cheap relative to the
      // per-page upserts already happening, and it's the smallest
      // visible step the UI can render.
      processedPages += chunk.length;
      await prisma.confluenceConnection.update({
        where: { orgId },
        data: { syncPageProcessed: processedPages },
      }).catch(() => {});
    }
  }

  // Heal any system-generated linkage that was lost since the last sync
  // (most commonly: ConfluencePage cascade-deleted by reconcile when
  // listPages excluded drafts; Repository row recreated with a new UUID
  // after a delete+re-add cycle, leaving DocCodeMatch.repoId set null).
  // Idempotent — no-op when the chain is already intact.
  await backfillGeneratedDocLinks({ orgId });

  if (await isCancelRequested()) {
    await recordCancelled();
    return;
  }

  // P1 incremental linking (2026-05-14): if NOTHING changed in this
  // ingest, the Confluence-side chain has nothing to do — skip the
  // link dispatch below.
  //
  // ATL-058 fix (2026-06-08): pre-fix this branch called
  // `refreshLifecycle.finish(syncJobId, "done")`. That was wrong because
  // the GitHub side runs IN PARALLEL on the same sync_jobs row
  // (ingestRepos → extractDeps → buildArch → linkDocsToCode →
  // computeFreshness). When Confluence finished the row early,
  // linkDocsToCode would hit IllegalTransitionError on
  // `advance("computing")` and the GitHub-side chain died silently —
  // the entire reason a cc_app commit wasn't picked up by Refresh.
  //
  // Rule: ingestConfluence advances the row, never terminates it. The
  // terminal `finish("done")` lives at computeFreshness — the last hop
  // in both parallel chains. True no-op refreshes (no changes in
  // EITHER side) leave the row active until the 5min reaper sweeps;
  // acceptable for now.
  //
  // `lastSyncedAt` stays on `ConfluenceConnection` (per-connection
  // book-keeping for the dashboard's "last synced at" badge).
  if (changedDbPageIds.length === 0) {
    await prisma.confluenceConnection.update({
      where: { orgId },
      data: { lastSyncedAt: new Date() },
    });
    if (isRefreshChain && syncJobId) {
      await refreshLifecycle.advance(syncJobId, "linking");
    }
    logger.info(
      { orgId, partialErrorCount: partialErrors.length },
      "Confluence ingestion complete — no content changes; GitHub-side chain may still finalize the sync_jobs row",
    );
    return;
  }

  // ATL-058: refresh-chain ingest now advances the lifecycle row to
  // `linking`; side-channel ingests (no syncJobId) skip it.
  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { lastSyncedAt: new Date() },
  });
  if (isRefreshChain && syncJobId) {
    await refreshLifecycle.advance(syncJobId, "linking");
  }

  // Dispatch link-docs-to-code job scoped to the changed pages only.
  // ATL-058: forward `parentSyncJobId` (this run's owned chain row) to
  // downstream link + compute so they advance/finish the same sync_jobs
  // row this ingest started on. Replaces the pre-ATL-058
  // `advanceSyncStage: true` flag, which signalled the same intent
  // through the about-to-be-dropped ConfluenceConnection.syncStage
  // column. Side-channel ingests (no syncJobId in our payload) do not
  // forward, so the downstream link runs as a side channel too.
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const llmQueue = new Queue("llm-analysis", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  await enqueue(
    llmQueue,
    JOBS.LINK_DOCS_TO_CODE,
    {
      orgId,
      pageIds: changedDbPageIds,
      ...(job.data.syncJobId ? { parentSyncJobId: job.data.syncJobId } : {}),
    },
    {
      parentJob: job as Job<{ parentRequestId?: string | null }>,
      opts: {
        jobId: deriveJobId({
          jobName: JOBS.LINK_DOCS_TO_CODE,
          orgId,
          triggerJobId: job.id ?? `ingestConfluence:${orgId}`,
        }),
      },
    },
  );
  await llmQueue.close();

  logger.info(
    { orgId, changedPageCount: changedDbPageIds.length },
    "Confluence ingestion complete — dispatched incremental link",
  );
}

/**
 * Remove local rows that no longer match upstream state.
 *
 * Three reconciliations happen here, in dependency order:
 *
 *  1. **Page moves** — a ConfluencePage whose `confluencePageId` now lives in
 *     a different upstream space. We delete the stale row in the old space so
 *     its hold on `ConfluencePage.docSourceId` (a global @unique column) is
 *     released before the new-space upsert tries to claim it. Without this,
 *     the upsert fails with P2002 and the whole sync rolls over.
 *
 *  2. **Page deletions** — within each space whose listPages succeeded,
 *     drop local pages whose `confluencePageId` is no longer in upstream.
 *     We skip spaces whose listPages threw (listFailedSpaceIds) — a transient
 *     API hiccup must never mass-delete local rows.
 *
 *  3. **Space deletions** — any local ConfluenceSpace whose
 *     `confluenceSpaceId` is no longer in upstream is deleted, cascading its
 *     pages. We only do this when listSpaces itself succeeded (caller guards
 *     by virtue of having returned a list at all — listSpaces throws on
 *     failure and bubbles up before we get here).
 *
 * DocSource rows are intentionally NOT deleted here. They live independently
 * of ConfluencePage and may be re-attached on the very next upsert
 * (e.g. page move) — deleting would cascade DocCodeMatch/FreshnessState/
 * proposals, losing reviewer work. The orphan-DocSource case is handled
 * downstream by retention reaping if it ever becomes a real issue.
 */
async function reconcileDeletions(args: {
  orgId: string;
  spaces: ConfluenceSpaceMeta[];
  pagesBySpaceId: Map<string, ConfluencePageMeta[]>;
  listFailedSpaceIds: Set<string>;
}): Promise<void> {
  const { orgId, spaces, pagesBySpaceId, listFailedSpaceIds } = args;

  const upstreamSpaceIds = new Set(spaces.map((s) => s.id));

  // Resolve upstream confluenceSpaceId → upstream pageIds, then translate to
  // local UUIDs in one query. Avoids a per-space round-trip.
  const localSpaces = await prisma.confluenceSpace.findMany({
    where: { orgId },
    select: { id: true, confluenceSpaceId: true },
  });
  const localSpaceIdByConfluenceId = new Map(
    localSpaces.map((s) => [s.confluenceSpaceId, s.id]),
  );

  // Build a global view: upstream pageId → upstream confluenceSpaceId.
  // Used by the move-detection query below.
  const upstreamSpaceIdByPageId = new Map<string, string>();
  for (const [confluenceSpaceId, pages] of pagesBySpaceId) {
    for (const p of pages) {
      upstreamSpaceIdByPageId.set(p.id, confluenceSpaceId);
    }
  }

  // (1 + 2) — gather every local page in every space whose listPages
  // succeeded, then categorize: kept / moved / deleted.
  const reconciledLocalSpaceIds: string[] = [];
  for (const space of spaces) {
    if (listFailedSpaceIds.has(space.id)) continue;
    const localSpaceId = localSpaceIdByConfluenceId.get(space.id);
    if (!localSpaceId) continue; // brand-new space, nothing to reconcile
    reconciledLocalSpaceIds.push(localSpaceId);
  }

  if (reconciledLocalSpaceIds.length > 0) {
    // Pull `status` so we can keep AI-generated drafts. Confluence v2's bulk
    // listing endpoints (BulkFetchAllowedPageStatus = ARCHIVED|CURRENT|
    // DELETED|TRASHED) cannot return drafts at all — so a draft is ALWAYS
    // "missing upstream" from the listPages perspective. Treating that as
    // "delete locally" wipes out every doc the user generated through
    // AntAtlas. Drafts are owned by us; we leave them alone here. If a user
    // explicitly trashes a draft via Confluence's UI it'd come back as
    // status=trashed via the bulk endpoint (or fall off entirely), which is
    // handled by a future direct-fetch verification pass — out of scope here.
    const localPages = await prisma.confluencePage.findMany({
      where: { spaceId: { in: reconciledLocalSpaceIds } },
      select: { id: true, spaceId: true, confluencePageId: true, status: true },
    });

    const idsToDelete: string[] = [];
    for (const lp of localPages) {
      if (lp.status === "draft") continue; // owned-by-us; bulk listing can't see it
      const upstreamConfluenceSpaceId = upstreamSpaceIdByPageId.get(lp.confluencePageId);
      if (upstreamConfluenceSpaceId === undefined) {
        // Page deleted upstream (we know listPages succeeded for lp.spaceId
        // because lp.spaceId ∈ reconciledLocalSpaceIds).
        idsToDelete.push(lp.id);
        continue;
      }
      const upstreamLocalSpaceId = localSpaceIdByConfluenceId.get(upstreamConfluenceSpaceId);
      if (upstreamLocalSpaceId && upstreamLocalSpaceId !== lp.spaceId) {
        // Page moved to a different space — drop the stale row so the new
        // space's upsert can take ownership of the docSourceId.
        idsToDelete.push(lp.id);
      }
    }

    if (idsToDelete.length > 0) {
      logger.info(
        { orgId, count: idsToDelete.length },
        "Reconciling: deleting moved/deleted Confluence pages",
      );
      await prisma.confluencePage.deleteMany({ where: { id: { in: idsToDelete } } });
    }
  }

  // (3) Space deletions. Cascade drops pages, freshness scores, etc.
  const staleSpaces = localSpaces.filter((s) => !upstreamSpaceIds.has(s.confluenceSpaceId));
  if (staleSpaces.length > 0) {
    logger.info(
      { orgId, count: staleSpaces.length, ids: staleSpaces.map((s) => s.confluenceSpaceId) },
      "Reconciling: deleting Confluence spaces no longer upstream",
    );
    await prisma.confluenceSpace.deleteMany({
      where: { id: { in: staleSpaces.map((s) => s.id) } },
    });
  }
}

/**
 * Restore the system-generated linkage chain (DocCodeRef + DocSource +
 * DocCodeMatch) for every `DocGeneration(status='created')` whose
 * underlying ConfluencePage now exists locally. Two failure modes this
 * heals:
 *
 *  1. **Lost ConfluencePage** — the page was cascade-deleted from a
 *     prior reconcile pass (e.g. before listPages was extended to include
 *     drafts). The cascade also removed DocCodeRef + FreshnessScore.
 *     `DocSource` and `DocCodeMatch` survived (they hang off the
 *     `externalId`-keyed DocSource, which has no FK to ConfluencePage),
 *     but the match's `repoId` was likely SetNull'd because the
 *     Repository row was deleted-and-re-added elsewhere.
 *
 *  2. **Repository UUID drift** — `ingestRepos` deletes repos no longer
 *     accessible via the GitHub App, then re-adds them on the next sync.
 *     The new row gets a fresh UUID; every `DocCodeMatch.repoId` that
 *     pointed at the old UUID is SetNull'd by Prisma's onDelete handler.
 *     `DocGeneration.repoId` is NOT a FK so it carries the stale UUID,
 *     but the title pattern (`<repoName> — Technical Documentation`)
 *     gives us a recovery path: resolve `repoName` to the current
 *     Repository row by `name`.
 *
 * Idempotent: re-running on an already-healed chain produces no writes
 * beyond the `update: {}` upsert no-op (Prisma still emits an UPDATE in
 * some cases, but the row data is unchanged).
 */
async function backfillGeneratedDocLinks(args: { orgId: string }): Promise<void> {
  const { orgId } = args;

  const gens = await prisma.docGeneration.findMany({
    where: { orgId, status: "created", confluencePageId: { not: null } },
    select: { id: true, repoId: true, confluencePageId: true, spaceId: true, title: true },
  });
  if (gens.length === 0) return;

  let healed = 0;
  for (const gen of gens) {
    const confluencePageId = gen.confluencePageId!;
    let page = await prisma.confluencePage.findFirst({
      where: { confluencePageId, space: { orgId } },
      select: { id: true, docSourceId: true },
    });

    if (!page) {
      // ConfluencePage was cascade-deleted (the original symptom that
      // started this whole investigation) AND Confluence v2's bulk listing
      // refuses to surface drafts so the per-space upsert loop above
      // can't bring it back either. Recreate the row directly from
      // DocGeneration metadata. We DON'T need to hit Confluence at all
      // here — generation already validated the page exists upstream
      // when it set status='created', and the engine doesn't care about
      // page body for the linkage decision (system_generated signal is
      // metadata-only).
      if (!gen.spaceId) continue; // no anchor to attach to; can't recreate
      // Verify the destination space exists locally AND belongs to this
      // org — the cross-tenant guard mirrors resolveRepoForGeneration.
      const space = await prisma.confluenceSpace.findUnique({
        where: { id: gen.spaceId },
        select: { id: true, orgId: true },
      });
      if (!space || space.orgId !== orgId) continue;
      page = await prisma.confluencePage.upsert({
        where: {
          spaceId_confluencePageId: { spaceId: gen.spaceId, confluencePageId },
        },
        create: {
          spaceId: gen.spaceId,
          confluencePageId,
          title: gen.title,
          status: "draft",
          lastUpdatedAt: new Date(),
        },
        // The `upsert` is defensive — if a concurrent create raced us, we'd
        // see the existing row here. Update its title/status to be consistent
        // with the generation record so downstream queries stay sane.
        update: { title: gen.title, status: "draft" },
        select: { id: true, docSourceId: true },
      });
      logger.info(
        { orgId, confluencePageId, title: gen.title },
        "Backfill: recreated missing ConfluencePage for AI-drafted doc",
      );
    }

    const repoId = await resolveRepoForGeneration(gen, orgId);
    if (!repoId) continue; // no current repo to attribute the doc to

    // ─── DocCodeRef (refType="generated") — surfaces isAiGenerated flag ──
    const refId = `generated-${page.id}-${repoId}`;
    await prisma.docCodeRef.upsert({
      where: { id: refId },
      create: {
        id: refId,
        pageId: page.id,
        repoId,
        refType: "generated",
        refValue: gen.title,
        confidence: 1.0,
      },
      update: {},
    });

    // ─── DocSource — the externalId-keyed parent of any match row ────────
    const docSource = await prisma.docSource.upsert({
      where: {
        orgId_provider_externalId: {
          orgId,
          provider: "confluence",
          externalId: confluencePageId,
        },
      },
      create: {
        orgId,
        provider: "confluence",
        externalId: confluencePageId,
        title: gen.title,
        lastSyncedAt: new Date(),
      },
      update: { title: gen.title, lastSyncedAt: new Date() },
    });
    if (!page.docSourceId) {
      await prisma.confluencePage.update({
        where: { id: page.id },
        data: { docSourceId: docSource.id },
      });
    }

    // ─── DocCodeMatch — `system_generated` is the strongest signal type;
    //     decide() yields status='confirmed' with primaryRepoId set.
    //     persistMatchDecision has a demotion guard that skips the upsert
    //     when an existing row is already in HUMAN_LOCKED_STATUSES (confirmed
    //     / rejected / deferred). That's correct for routine system re-
    //     decisions but it ALSO blocks a benign repoId-rescue update when the
    //     existing match was set to confirmed by an earlier system_generated
    //     decision and then had its repoId SetNull'd by a Repository delete.
    //
    //     Split the work in two:
    //       1. If a match already exists, do a targeted repoId update — no
    //          status change, no MatchSignal rewrite. This rescues the very
    //          common case (the MFE scenario) without touching trust.
    //       2. Otherwise call persistMatchDecision normally to create the
    //          full chain (match + signals + decision log).
    const existingMatch = await prisma.docCodeMatch.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId: docSource.id } },
      select: { id: true, repoId: true },
    });

    if (existingMatch) {
      if (existingMatch.repoId !== repoId) {
        await prisma.docCodeMatch.update({
          where: { id: existingMatch.id },
          data: { repoId },
        });
      }
    } else {
      const signals = [
        {
          type: "system_generated" as const,
          source: "doc-generator",
          value: gen.title,
          weight: 1.0,
          repoId,
          evidenceText: `AI-generated doc for ${gen.title}`,
          evidenceLocation: "backfillGeneratedDocLinks",
        },
      ];
      const decision = decide(signals);
      await persistMatchDecision(prisma, {
        orgId,
        docSourceId: docSource.id,
        signals,
        decision,
        reason: "backfill: re-establishing system_generated link after upstream/repo churn",
      });
    }
    healed++;
  }

  if (healed > 0) {
    logger.info({ orgId, count: healed }, "Backfilled generated-doc linkage");
  }
}

/**
 * Resolve the current Repository.id for a DocGeneration. Two-step
 * fallback chain:
 *   1. DocGeneration.repoId still points at an existing Repository → use it.
 *   2. Title pattern `<repoName> — *` resolves a Repository by name in this org.
 * Returns null when neither succeeds; the caller skips the heal.
 */
async function resolveRepoForGeneration(
  gen: { repoId: string | null; title: string },
  orgId: string,
): Promise<string | null> {
  if (gen.repoId) {
    const repo = await prisma.repository.findUnique({ where: { id: gen.repoId } });
    if (repo && repo.orgId === orgId) return repo.id;
  }
  // Title format produced by generateDocs: "${repo.name} — Technical Documentation".
  // Use the EM-DASH (U+2014) as the delimiter — matches what generateDocs writes
  // and avoids false-positive matches on titles that happen to contain " - ".
  const idx = gen.title.indexOf(" — ");
  if (idx > 0) {
    const repoName = gen.title.slice(0, idx).trim();
    if (repoName) {
      const repo = await prisma.repository.findFirst({
        where: { orgId, name: repoName },
        select: { id: true },
      });
      if (repo) return repo.id;
    }
  }
  return null;
}
