import { PrismaClient } from "@prisma/client";
import pino from "pino";
import {
  JOBS,
  type ChangePathKind,
  type ClassifyChangePayload,
  type GitHubCommitDetailFile,
  parseCommitKind,
  truncateCommitHeadline,
} from "@antatlas/shared";
import { listCommits, getCommitDetail } from "../integrations/github.client.js";
import { webhookQueue, freshnessQueue } from "../queues.js";
import { affectedPagesForCommit } from "./affectedPagesForCommit.js";

const prisma = new PrismaClient();
const logger = pino({ name: "backfillRepoChangeEvents" });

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
  classifyEnqueued: number;
  walked: number;
  /** S1.5 — pages for which a targeted COMPUTE_FRESHNESS was enqueued. */
  freshnessEnqueued: number;
}

export interface BackfillOptions {
  /** Called periodically with completion fraction in [0, 1]. Throttled
   *  internally so a 50-commit walk doesn't trigger 50 DB writes. */
  onProgress?: (fraction: number) => Promise<void>;
}

export async function backfillRepoChangeEvents(
  token: string,
  repo: RepoSlim,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  const [owner] = repo.fullName.split("/");
  if (!owner) {
    logger.warn({ repoId: repo.id, fullName: repo.fullName }, "Cannot parse owner");
    return { inserted: 0, alreadyPresent: 0, classifyEnqueued: 0, walked: 0, freshnessEnqueued: 0 };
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
  let classifyEnqueued = 0;
  // S1.5 — accumulate touched paths across ALL newly-inserted commits so
  // we can fire ONE targeted COMPUTE_FRESHNESS at the end of the walk,
  // covering the union of pages whose linked code just changed. Mirrors
  // the push-webhook chain (processPushEvent.ts) but for the
  // Refresh-button / nightly-cron ingest path. `removed` paths
  // intentionally excluded — a removed file can't reference a doc.
  const touchedPaths = new Set<string>();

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

  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!;
    try {
      const authoredRaw = commit.commit.author?.date;
      if (!authoredRaw) continue;
      const authoredAt = new Date(authoredRaw);
      if (Number.isNaN(authoredAt.getTime())) continue;

      // Detect whether this commit is already in the event log; we want to
      // skip the per-commit detail fetch if so, to save GitHub API budget.
      const existing = await prisma.repoChangeEvent.findUnique({
        where: {
          orgId_repoId_commitSha: {
            orgId: repo.orgId,
            repoId: repo.id,
            commitSha: commit.sha,
          },
        },
        select: { id: true },
      });
      if (existing) {
        alreadyPresent++;
        continue;
      }

      let detail;
      try {
        detail = await getCommitDetail(token, owner, repo.name, commit.sha);
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), sha: commit.sha },
          "getCommitDetail failed — skipping commit",
        );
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
        await webhookQueue.add(JOBS.CLASSIFY_CHANGE, classifyPayload);
        classifyEnqueued++;
      }
    } finally {
      // Tick progress for every iteration, including skipped/error ones —
      // the user-facing spinner should reflect commits walked, not commits
      // successfully inserted.
      await reportProgress(i);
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
      await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, {
        orgId: repo.orgId,
        pageIds: affectedPageIds,
      });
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
      classifyEnqueued,
      freshnessEnqueued,
    },
    "Backfill complete",
  );

  return { inserted, alreadyPresent, classifyEnqueued, walked: commits.length, freshnessEnqueued };
}
