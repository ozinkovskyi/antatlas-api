import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  enqueue,
  deriveJobId,
  type ChangePathKind,
  type ClassifyChangePayload,
  type GitHubCommitDetailFile,
  parseCommitKind,
  truncateCommitHeadline,
} from "@antatlas/shared";
import { listCommits, getCommitDetail } from "../integrations/github.client.js";
import { webhookQueue, freshnessQueue } from "../queues.js";
import { affectedPagesForCommit } from "./affectedPagesForCommit.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("backfillRepoChangeEvents");

// P1.2d — backfill RepoChangeEvent rows from recent commit history.
//
// Re-sync alone (legacy ingestRepos) refreshes File metadata but doesn't
// populate the event log that the new freshness algorithm reads from
// (RepoChangeEvent + ChangedFileSignal + SpecChangeSignal). Without this
// backfill, freshness for a repo is stale until the first push webhook
// arrives — fine for active repos, broken for "we just connected the App"
// or "missed events" cases.
//
// Trust model: GitHub's commit-detail endpoint returns paths + patch hunks;
// we consume `filename` + `status` ONLY. The patch field is intentionally
// not read, in line with the same invariant as withEphemeralFetch.

const MAX_COMMITS_PER_BACKFILL = 50;
const DEFAULT_BACKFILL_WINDOW_DAYS = 30;

/** Map GitHub's commit-detail file status enum onto our ChangePathKind enum. */
function statusToChangeKind(status: GitHubCommitDetailFile["status"]): ChangePathKind | null {
  switch (status) {
    case "added":
    case "copied":
      return "added";
    case "removed":
      return "removed";
    case "modified":
    case "changed":
    case "type_changed":
      return "modified";
    case "renamed":
      return "renamed";
    case "unchanged":
      return null; // no-op file in the commit
  }
}

interface RepoSlim {
  id: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  orgId: string;
}

export interface BackfillResult {
  inserted: number;
  alreadyPresent: number;
  /** Rows that already existed but had incomplete author info — updated
   *  in place from the commit-list payload without spending an extra
   *  detail API call. Self-healing path for rows ingested before
   *  authorName capture or before GitHub's webhook resolved the login. */
  enriched: number;
  classifyEnqueued: number;
  walked: number;
  /** S1.5 — pages for which a targeted COMPUTE_FRESHNESS was enqueued. */
  freshnessEnqueued: number;
}

export interface BackfillOptions {
  /** Called periodically with completion fraction in [0, 1]. Throttled
   *  internally so a 50-commit walk doesn't trigger 50 DB writes. */
  onProgress?: (fraction: number) => Promise<void>;
  /** Parent BullMQ job used to forward `parentRequestId` into downstream
   *  CLASSIFY_CHANGE + COMPUTE_FRESHNESS enqueues. Omit in tests; the
   *  enqueue() wrapper resolves to null in that case. */
  parentJob?: Job<{ parentRequestId?: string | null }>;
}

export async function backfillRepoChangeEvents(
  token: string,
  repo: RepoSlim,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  // ATL-047 — bind from parentJob when caller threaded it down (post-ATL-046).
  // No parentJob in tests + cron-equivalent flows → fields fall through to null.
  const logger = sharedLogger("backfillRepoChangeEvents", options.parentJob ?? {});
  const [owner] = repo.fullName.split("/");
  if (!owner) {
    logger.warn({ repoId: repo.id, fullName: repo.fullName }, "Cannot parse owner");
    return { inserted: 0, alreadyPresent: 0, enriched: 0, classifyEnqueued: 0, walked: 0, freshnessEnqueued: 0 };
  }

  // Find the most recent existing event for this repo. New commits since
  // that timestamp are what we backfill; we cap further so a long-inactive
  // repo doesn't replay months of history in one shot.
  const latest = await prisma.repoChangeEvent.findFirst({
    where: { orgId: repo.orgId, repoId: repo.id },
    orderBy: { authoredAt: "desc" },
    select: { authoredAt: true },
  });

  const windowFloor = new Date(Date.now() - DEFAULT_BACKFILL_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const since = latest?.authoredAt ?? windowFloor;

  const commits = await listCommits(token, owner, repo.name, {
    since: since.toISOString(),
    perPage: MAX_COMMITS_PER_BACKFILL,
    sha: repo.defaultBranch,
  });

  logger.info(
    {
      repoId: repo.id,
      fullName: repo.fullName,
      since: since.toISOString(),
      walked: commits.length,
    },
    "Backfilling commits",
  );

  let inserted = 0;
  let alreadyPresent = 0;
  let enriched = 0;
  let classifyEnqueued = 0;
  // S1.5 — accumulate touched paths across ALL newly-inserted commits so
  // we can fire ONE targeted COMPUTE_FRESHNESS at the end of the walk,
  // covering the union of pages whose linked code just changed. Mirrors
  // the push-webhook chain (processPushEvent.ts) but for the
  // Refresh-button / nightly-cron ingest path. `removed` paths
  // intentionally excluded — a removed file can't reference a doc.
  const touchedPaths = new Set<string>();

  // GitHub-sync speedup #4 — bulk-dedup BEFORE the per-commit loop so we
  // skip N sequential findUnique calls. The per-row create stays (the
  // event.id is needed for the classify-change enqueue downstream).
  // Heal pass for existing rows with null authorLogin/authorName runs in
  // a single $transaction at the end of this block instead of N inline
  // updates. listCommits already carries the author payload, so no
  // extra GitHub API call is spent on the heal.
  const existingRows = commits.length > 0
    ? await prisma.repoChangeEvent.findMany({
        where: {
          orgId: repo.orgId,
          repoId: repo.id,
          commitSha: { in: commits.map((c) => c.sha) },
        },
        select: { id: true, commitSha: true, authorLogin: true, authorName: true },
      })
    : [];
  const existingBySha = new Map(existingRows.map((r) => [r.commitSha, r]));

  const healOps: Array<ReturnType<typeof prisma.repoChangeEvent.update>> = [];
  for (const commit of commits) {
    const row = existingBySha.get(commit.sha);
    if (!row) continue;
    const nextAuthorName = row.authorName ?? commit.commit?.author?.name ?? null;
    // Never overwrite a non-null login (webhook-resolved usernames can
    // be present even when the REST API can't resolve the email mapping
    // — preserving the richer source).
    const nextAuthorLogin = row.authorLogin ?? commit.author?.login ?? null;
    if (nextAuthorName !== row.authorName || nextAuthorLogin !== row.authorLogin) {
      healOps.push(
        prisma.repoChangeEvent.update({
          where: { id: row.id },
          data: { authorName: nextAuthorName, authorLogin: nextAuthorLogin },
        }),
      );
    }
  }
  if (healOps.length > 0) {
    await prisma.$transaction(healOps);
    enriched += healOps.length;
  }
  alreadyPresent = existingRows.length - healOps.length;

  // Throttle progress callbacks: only fire when the fraction has advanced
  // by at least PROGRESS_STEP (or on first/last commit). 50 commits * 5%
  // step → ~10 callbacks per backfill instead of 50 DB writes.
  const PROGRESS_STEP = 0.05;
  let lastReported = 0;
  async function reportProgress(idx: number) {
    if (!options.onProgress || commits.length === 0) return;
    const fraction = (idx + 1) / commits.length;
    if (idx === commits.length - 1 || fraction - lastReported >= PROGRESS_STEP) {
      lastReported = fraction;
      try {
        await options.onProgress(fraction);
      } catch {
        // progress is best-effort — never let it fail backfill
      }
    }
  }

  // GitHub-sync speedup #5 — parallel-fetch getCommitDetail for all new
  // commits with concurrency cap. The previous sequential loop was 150ms ×
  // N (= ~7.5s for 50 commits). Pre-fetching in batches of 5 yields
  // ~ceil(N/5) × 150ms (= ~1.5s for 50). DB writes remain sequential
  // below to preserve event-create ordering + touchedPaths accumulation.
  // 5000/hr GitHub API budget easily absorbs the parallelism.
  const DETAIL_CONCURRENCY = 5;
  const detailBySha = new Map<string, Awaited<ReturnType<typeof getCommitDetail>> | null>();
  const commitsNeedingDetail = commits.filter((c) => {
    if (existingBySha.has(c.sha)) return false;
    const raw = c.commit.author?.date;
    if (!raw) return false;
    // Skip unparseable timestamps too — the per-commit loop below would
    // skip them anyway, so don't waste an API call here.
    return !Number.isNaN(new Date(raw).getTime());
  });
  for (let i = 0; i < commitsNeedingDetail.length; i += DETAIL_CONCURRENCY) {
    const batch = commitsNeedingDetail.slice(i, i + DETAIL_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (c) => {
        try {
          const d = await getCommitDetail(token, owner, repo.name, c.sha);
          return [c.sha, d] as const;
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), sha: c.sha },
            "getCommitDetail failed — skipping commit",
          );
          return [c.sha, null] as const;
        }
      }),
    );
    for (const [sha, d] of results) detailBySha.set(sha, d);
  }

  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!;
    try {
      const authoredRaw = commit.commit.author?.date;
      if (!authoredRaw) continue;
      const authoredAt = new Date(authoredRaw);
      if (Number.isNaN(authoredAt.getTime())) continue;

      // Speedup #4: skip existing rows (already dedup'd + healed above).
      if (existingBySha.has(commit.sha)) {
        continue;
      }

      // Speedup #5: detail was pre-fetched in parallel above. `null`
      // means the parallel fetch failed for this commit — already logged.
      const detail = detailBySha.get(commit.sha);
      if (!detail) {
        continue;
      }

      // S1.1 — capture the trimmed (≤200 char) headline from the
      // commit list response. listCommits already returns `commit.commit.message`;
      // we extract the first line and discard the body, matching the push-route
      // boundary trim. commitKind is parsed from the same headline.
      const rawMessage = commit.commit.message;
      // P2.2 (2026-05-14) — collect filesChanged BEFORE persisting the
      // event so the commitKind fallback heuristic can see them. The
      // `paths` array below already needs the same data — pre-extract
      // filenames so both consumers (parseCommitKind + downstream
      // classifyChange enqueue) read the same set.
      const allFiles = (detail.files ?? []).map((f) => f.filename);

      const event = await prisma.repoChangeEvent.create({
        data: {
          orgId: repo.orgId,
          repoId: repo.id,
          commitSha: commit.sha,
          ref: `refs/heads/${repo.defaultBranch}`,
          parentSha: commit.parents[0]?.sha ?? null,
          authorLogin: commit.author?.login ?? null,
          authorName: commit.commit?.author?.name ?? null,
          authoredAt,
          source: "backfill",
          prNumber: null,
          commitKind: parseCommitKind(rawMessage, allFiles),
          commitHeadline: truncateCommitHeadline(rawMessage),
        },
        select: { id: true },
      });
      inserted++;

      const paths: Array<{ path: string; changeKind: ChangePathKind }> = [];
      for (const f of detail.files ?? []) {
        const kind = statusToChangeKind(f.status);
        if (!kind) continue;
        paths.push({ path: f.filename, changeKind: kind });
        // S1.5 — feed the cross-commit touched-paths set, excluding
        // `removed` (those can't possibly reference a doc anymore).
        if (kind !== "removed") touchedPaths.add(f.filename);
      }

      if (paths.length > 0) {
        const classifyPayload: ClassifyChangePayload = {
          orgId: repo.orgId,
          eventId: event.id,
          paths,
        };
        await enqueue(webhookQueue, JOBS.CLASSIFY_CHANGE, classifyPayload, {
          parentJob: options.parentJob,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.CLASSIFY_CHANGE,
              orgId: repo.orgId,
              eventId: event.id,
            }),
          },
        });
        classifyEnqueued++;
      }
    } finally {
      // Tick progress for every iteration, including skipped/error ones —
      // the user-facing spinner should reflect commits walked, not commits
      // successfully inserted.
      await reportProgress(i);
    }
  }

  // Legacy enrichment pass: heal rows whose authorName is null AND whose
  // authoredAt sits before the `since` cutoff (i.e. were missed by the
  // main walk above). One getCommitDetail call per legacy row, bounded
  // by LEGACY_ENRICHMENT_CAP so a freshly-migrated repo with thousands
  // of legacy rows doesn't burn the GitHub API budget in one sync — the
  // remainder is healed across subsequent syncs. Existing non-null
  // authorLogin is preserved (webhook-resolved usernames can be present
  // even when the REST API can't resolve the email).
  const LEGACY_ENRICHMENT_CAP = 50;
  const legacyRows = await prisma.repoChangeEvent.findMany({
    where: {
      orgId: repo.orgId,
      repoId: repo.id,
      authorName: null,
      authoredAt: { lt: since },
    },
    select: { id: true, commitSha: true, authorLogin: true },
    take: LEGACY_ENRICHMENT_CAP,
  });
  let legacyEnrichmentRemaining = 0;
  if (legacyRows.length === LEGACY_ENRICHMENT_CAP) {
    const totalLegacy = await prisma.repoChangeEvent.count({
      where: {
        orgId: repo.orgId,
        repoId: repo.id,
        authorName: null,
        authoredAt: { lt: since },
      },
    });
    legacyEnrichmentRemaining = Math.max(0, totalLegacy - LEGACY_ENRICHMENT_CAP);
  }
  for (const row of legacyRows) {
    try {
      const detail = await getCommitDetail(token, owner, repo.name, row.commitSha);
      const nextAuthorName = detail.commit?.author?.name ?? null;
      const nextAuthorLogin = row.authorLogin ?? detail.author?.login ?? null;
      if (nextAuthorName == null && nextAuthorLogin === row.authorLogin) continue;
      await prisma.repoChangeEvent.update({
        where: { id: row.id },
        data: { authorName: nextAuthorName, authorLogin: nextAuthorLogin },
      });
      enriched++;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), sha: row.commitSha },
        "Legacy author enrichment failed — skipping commit",
      );
    }
  }

  // S1.5 — after the commit-walk loop, enqueue ONE targeted
  // COMPUTE_FRESHNESS for the union of pages whose linked code just
  // changed. Without this, the Refresh-button / nightly-cron ingest
  // path silently skipped freshness recompute (only the webhook path
  // triggered it, via processPushEvent — but webhooks can't reach
  // localhost in dev, so the dashboard's freshness state never moved
  // off "stale" without a manual nudge).
  let freshnessEnqueued = 0;
  if (touchedPaths.size > 0) {
    const affectedPageIds = await affectedPagesForCommit({
      prisma,
      repoId: repo.id,
      changedPaths: [...touchedPaths],
    });
    if (affectedPageIds.length > 0) {
      await enqueue(
        freshnessQueue,
        JOBS.COMPUTE_FRESHNESS,
        { orgId: repo.orgId, pageIds: affectedPageIds },
        {
          parentJob: options.parentJob,
          opts: {
            jobId: deriveJobId({
              jobName: JOBS.COMPUTE_FRESHNESS,
              orgId: repo.orgId,
              triggerJobId: options.parentJob?.id ?? `backfill:${repo.id}`,
            }),
          },
        },
      );
      freshnessEnqueued = affectedPageIds.length;
      logger.info(
        { orgId: repo.orgId, repoId: repo.id, pageIds: affectedPageIds, count: affectedPageIds.length },
        "Enqueued targeted freshness recompute for ingest-affected pages",
      );
    }
  }

  logger.info(
    {
      repoId: repo.id,
      fullName: repo.fullName,
      walked: commits.length,
      inserted,
      alreadyPresent,
      enriched,
      legacyEnrichmentRemaining,
      classifyEnqueued,
      freshnessEnqueued,
    },
    "Backfill complete",
  );

  return { inserted, alreadyPresent, enriched, classifyEnqueued, walked: commits.length, freshnessEnqueued };
}
