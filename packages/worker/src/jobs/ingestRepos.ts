import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  SYNC_STATUS,
  enqueue,
  deriveJobId,
  IngestReposPayloadSchema,
  type IngestReposPayload,
} from "@antatlas/shared";
import {
  getInstallationToken,
  listRepos,
  listCommits,
  getFileTree,
  getFileCommits,
  getFileContent,
  getFileContentOrNull,
} from "../integrations/github.client.js";
import { isLikelySpecPath, parseSpec } from "../parsers/openapi.js";
import { parseCodeowners, type CodeownersRule } from "../parsers/codeowners.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { backfillRepoChangeEvents } from "./backfillRepoChangeEvents.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const CODEOWNERS_CANDIDATES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

const prisma = new PrismaClient();
const logger = baseLogger("ingestRepos");

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".txt"]);
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".java", ".rb", ".rs"]);

function getExtension(path: string): string | null {
  const lastDot = path.lastIndexOf(".");
  if (lastDot === -1) return null;
  return path.substring(lastDot).toLowerCase();
}

// Batch file commit fetching — only for key files to stay within rate limits
const COMMIT_FETCH_LIMIT = 500;

// Cap how many spec files we fetch per repo. OpenAPI/Swagger files are rare,
// but a misnamed monorepo could otherwise spend the whole rate-limit budget
// here. If a repo legitimately has more, the cap surfaces as a missed signal
// rather than a job failure.
const SPEC_FETCH_LIMIT = 10;

async function updateSyncJob(syncJobId: string | undefined, data: { progress?: number; status?: string; error?: string; completedAt?: Date }) {
  if (!syncJobId) return;
  try {
    await prisma.syncJob.update({ where: { id: syncJobId }, data });
  } catch { /* non-fatal */ }
}

export async function processGitHubIngestion(job: Job<IngestReposPayload>) {
  const logger = sharedLogger("ingestRepos", job);
  // ATL-016 — validate payload shape at the consumer entry.
  IngestReposPayloadSchema.parse(job.data);
  const { orgId, installationId, syncJobId } = job.data;
  logger.info({ orgId, installationId, syncJobId }, "Starting GitHub repo ingestion");

  try {
    await doIngestion(job);
    await updateSyncJob(syncJobId, { status: SYNC_STATUS.DONE, progress: 100, completedAt: new Date() });
  } catch (err) {
    await updateSyncJob(syncJobId, { status: SYNC_STATUS.FAILED, error: String(err), completedAt: new Date() });
    throw err;
  }
}

async function doIngestion(job: Job<IngestReposPayload>) {
  const logger = sharedLogger("ingestRepos", job);
  const { orgId, installationId, syncJobId, repoIds, githubRepoIds } = job.data;

  await updateSyncJob(syncJobId, { progress: 5 });
  const token = await getInstallationToken(installationId);
  let repos = await listRepos(token);

  // P1.2d — honour the repoIds filter when set. Previously this parameter
  // was declared on the payload but never read; clicking the per-repo
  // re-sync button effectively triggered an org-wide ingest.
  const scopedToRepoIds = !!(repoIds && repoIds.length > 0);
  if (scopedToRepoIds) {
    const requested = await prisma.repository.findMany({
      where: { orgId, id: { in: repoIds! } },
      select: { githubRepoId: true },
    });
    const allowed = new Set(requested.map((r) => r.githubRepoId.toString()));
    repos = repos.filter((r) => allowed.has(BigInt(r.id).toString()));
    logger.info(
      { orgId, requestedCount: repoIds!.length, matchedCount: repos.length },
      "Filtered ingestion to requested repos",
    );
  }

  // Newly-added-repos filter: caller (the "Manage access on GitHub → Sync"
  // flow) hands us a list of GitHub-side ids that don't yet exist in our
  // DB. We can't go via Repository.findMany the way the repoIds path does
  // because there's no row to look up — so we filter listRepos output
  // directly. Composes with the repoIds filter (intersection) when both
  // are set, though no flow currently uses both at once.
  const scopedToGithubRepoIds = !!(githubRepoIds && githubRepoIds.length > 0);
  if (scopedToGithubRepoIds) {
    const allowed = new Set(githubRepoIds!);
    repos = repos.filter((r) => allowed.has(String(r.id)));
    logger.info(
      { orgId, requestedCount: githubRepoIds!.length, matchedCount: repos.length },
      "Filtered ingestion to githubRepoIds",
    );
  }

  logger.info({ orgId, repoCount: repos.length }, "Fetched repo list");
  await updateSyncJob(syncJobId, { progress: 10 });

  // Win #7 — monotonic progress guard. With 3 parallel repos writing to the
  // shared `syncJob.progress` field, naive `updateSyncJob({ progress })`
  // calls race and the dashboard spinner can oscillate (e.g. 29 → 11 → 21).
  // This closure tracks the highest progress written so far per ingest call
  // and skips any write that would move backwards.
  let lastProgressWritten = 10;
  const writeProgress = async (p: number): Promise<void> => {
    if (p <= lastProgressWritten) return;
    lastProgressWritten = p;
    await updateSyncJob(syncJobId, { progress: p });
  };

  // Per-repo progress carving: each repo gets an equal slice of the 10..80%
  // band, sub-divided into stages so the dashboard spinner ticks during
  // long phases (file commits, specs, backfill) instead of jumping 10→80
  // at the end. Sub-stage fractions sum to 1.0:
  //   tree+files upsert: 0.20   (cheap, lots of small DB writes)
  //   per-file commits : 0.40   (up to 500 GitHub calls per repo)
  //   specs            : 0.05   (rare, capped)
  //   backfill         : 0.30   (up to 50 GitHub calls per repo)
  //   final            : 0.05
  const REPO_BAND = 70;
  function repoStageProgress(ri: number, fractionWithinRepo: number): number {
    const repoFloor = 10 + (ri / repos.length) * REPO_BAND;
    const repoCeil = 10 + ((ri + 1) / repos.length) * REPO_BAND;
    return Math.round(repoFloor + Math.min(1, Math.max(0, fractionWithinRepo)) * (repoCeil - repoFloor));
  }

  const processRepoIngest = async (
    ghRepo: typeof repos[number],
    ri: number,
  ): Promise<void> => {
    const [owner] = ghRepo.full_name.split("/");

    const repo = await prisma.repository.upsert({
      where: { orgId_githubRepoId: { orgId, githubRepoId: BigInt(ghRepo.id) } },
      create: {
        orgId,
        githubRepoId: BigInt(ghRepo.id),
        name: ghRepo.name,
        fullName: ghRepo.full_name,
        defaultBranch: ghRepo.default_branch,
        language: ghRepo.language,
      },
      update: {
        name: ghRepo.name,
        fullName: ghRepo.full_name,
        defaultBranch: ghRepo.default_branch,
        language: ghRepo.language,
      },
    });

    // GitHub-sync speedup #1 — Cheap HEAD probe via listCommits(perPage=1).
    // ~150ms / 1 API call. If the defaultBranch HEAD hasn't moved since the
    // last successful ingest, the file-tree walk + per-file getFileCommits
    // (up to 500 sequential API calls per repo) + backfillRepoChangeEvents
    // are all guaranteed no-ops — skip them entirely. Saves 30-120s per
    // unchanged repo, which is the dominant cost on a typical refresh.
    let currentHead: string | null = null;
    try {
      const probe = await listCommits(token, owner!, ghRepo.name, {
        sha: ghRepo.default_branch,
        perPage: 1,
      });
      currentHead = probe[0]?.sha ?? null;
    } catch (err) {
      // Probe failure (rate-limit, transient 5xx) is non-fatal — fall
      // through to the full ingest path. `currentHead` stays null so the
      // success-side update at the bottom won't write a bogus value.
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), repoId: repo.id },
        "HEAD probe failed — proceeding with full ingest",
      );
    }

    if (currentHead && currentHead === repo.lastSyncedHeadSha) {
      logger.info(
        { repoId: repo.id, fullName: ghRepo.full_name, head: currentHead.slice(0, 7) },
        "Repo unchanged since last sync — skipping ingest",
      );
      // Consume this repo's slice of the progress band so the spinner
      // doesn't jump backwards when subsequent repos run.
      await writeProgress(repoStageProgress(ri, 1.0));
      return;
    }

    logger.info({ repoId: repo.id, fullName: ghRepo.full_name }, "Fetching file tree");

    let treeFiles;
    try {
      treeFiles = await getFileTree(token, owner!, ghRepo.name, ghRepo.default_branch);
    } catch (err) {
      logger.error({ err, repoId: repo.id }, "Failed to fetch file tree, skipping repo");
      return;
    }

    // Upsert files in batches of 100
    const BATCH_SIZE = 100;
    let fileCount = 0;

    for (let i = 0; i < treeFiles.length; i += BATCH_SIZE) {
      const batch = treeFiles.slice(i, i + BATCH_SIZE);

      await prisma.$transaction(
        batch.map((f) => {
          const ext = getExtension(f.path);
          const isDoc = ext ? DOC_EXTENSIONS.has(ext) : false;
          return prisma.file.upsert({
            where: { repoId_path: { repoId: repo.id, path: f.path } },
            create: {
              repoId: repo.id,
              path: f.path,
              extension: ext,
              contentHash: f.sha,
              sizeBytes: f.size ?? null,
              isDoc,
            },
            update: {
              contentHash: f.sha,
              sizeBytes: f.size ?? null,
            },
          });
        }),
      );
      fileCount += batch.length;
    }

    // B5.10: prune File rows whose path is no longer in the GitHub tree.
    // Without this, every rename/delete leaves a dead File behind, and
    // DocCodeRef.fileId (ON DELETE SET NULL) never gets nulled — orphan
    // refs accumulate and point at paths that don't exist anymore.
    const currentTreePaths = treeFiles.map((f) => f.path);
    const pruned = await prisma.file.deleteMany({
      where: { repoId: repo.id, path: { notIn: currentTreePaths } },
    });
    if (pruned.count > 0) {
      logger.info({ repoId: repo.id, prunedCount: pruned.count }, "Pruned files removed from repo tree");
    }

    // Stage 1 done: tree + files upserted (0.20 of repo's band)
    await writeProgress(repoStageProgress(ri, 0.20));

    // Fetch commit dates for code files (limited to avoid rate limits)
    const codeFiles = treeFiles
      .filter((f) => {
        const ext = getExtension(f.path);
        return ext ? CODE_EXTENSIONS.has(ext) : false;
      })
      .slice(0, COMMIT_FETCH_LIMIT);

    // GitHub-sync speedup #2 — bulk-load existing File rows so we can skip
    // getFileCommits for files whose blob SHA (`contentHash`) didn't change
    // since last sync. If the blob is byte-identical, the file's latest
    // commit cannot have moved → all 3 `lastCommit*` fields are still
    // current. On a typical repo where 5-20 files change out of 200, this
    // skips ~95% of the per-file API calls.
    const existingByPath = new Map<string, { contentHash: string | null }>();
    if (codeFiles.length > 0) {
      const rows = await prisma.file.findMany({
        where: { repoId: repo.id, path: { in: codeFiles.map((f) => f.path) } },
        select: { path: true, contentHash: true },
      });
      for (const r of rows) existingByPath.set(r.path, { contentHash: r.contentHash });
    }

    // Throttle progress writes during the commit-fetch loop: ~10 ticks per
    // repo (or every 50 files, whichever fewer). The loop is the slowest
    // part of single-repo sync — without ticks the spinner sat at 20%.
    const commitProgressEvery = Math.max(1, Math.floor(codeFiles.length / 10));
    for (let fi = 0; fi < codeFiles.length; fi++) {
      const f = codeFiles[fi]!;
      const existing = existingByPath.get(f.path);
      // Speedup #2: blob unchanged → skip the API call entirely.
      const blobUnchanged = !!existing && existing.contentHash === f.sha;
      if (!blobUnchanged) {
        try {
          const commits = await getFileCommits(token, owner!, ghRepo.name, f.path);
          const latest = commits[0];
          if (latest) {
            await prisma.file.updateMany({
              where: { repoId: repo.id, path: f.path },
              data: {
                lastCommitSha: latest.sha,
                lastCommitDate: new Date(latest.commit.author.date),
                lastCommitAuthor: latest.commit.author.name,
              },
            });
          }
        } catch {
          // Non-fatal — continue
        }
      }

      if (fi > 0 && fi % commitProgressEvery === 0) {
        const fileFraction = (fi + 1) / codeFiles.length;
        await writeProgress(repoStageProgress(ri, 0.20 + fileFraction * 0.40));
      }
    }

    // Stage 2 done: per-file commits fetched (cumulative 0.60 of repo)
    await writeProgress(repoStageProgress(ri, 0.60));

    // ── Spec ingestion (N1) ────────────────────────────────────────────
    // Detect openapi/swagger files in the tree and persist their extracted
    // symbols on Spec.summary. Failures are non-fatal — we'd rather skip a
    // malformed spec than break the whole repo sync.
    //
    // lastModifiedAt advances only when the file's contentHash actually
    // changes; that is the load-bearing signal N2 will plumb through
    // computeFreshness to detect spec drift.
    const specFiles = treeFiles
      .filter((f) => isLikelySpecPath(f.path))
      .slice(0, SPEC_FETCH_LIMIT);
    let specCount = 0;
    for (const sf of specFiles) {
      try {
        const externalId = `${ghRepo.full_name}:${sf.path}`;
        const existing = await prisma.spec.findUnique({
          where: {
            orgId_source_externalId: { orgId, source: "openapi", externalId },
          },
          select: { id: true, contentHash: true },
        });
        const changed = !existing || existing.contentHash !== sf.sha;
        if (!changed) continue;

        const summary = await withEphemeralFetch(
          {
            orgId,
            jobId: String(job.id ?? ""),
            jobName: JOBS.INGEST_REPOS,
            provider: "github",
            resource: sf.path,
          },
          () => getFileContent(token, owner!, ghRepo.name, sf.path),
          (content) => parseSpec(content, sf.path),
        );
        if (!summary) continue;

        await prisma.spec.upsert({
          where: {
            orgId_source_externalId: { orgId, source: "openapi", externalId },
          },
          create: {
            orgId,
            source: "openapi",
            externalId,
            title: summary.title,
            contentHash: sf.sha,
            summary: summary as object,
            lastModifiedAt: new Date(),
          },
          update: {
            title: summary.title,
            contentHash: sf.sha,
            summary: summary as object,
            lastModifiedAt: new Date(),
          },
        });
        specCount += 1;
      } catch (err) {
        logger.warn({ err, repoId: repo.id, path: sf.path }, "Failed to ingest spec");
      }
    }
    if (specCount > 0) {
      logger.info({ repoId: repo.id, specCount }, "Specs ingested");
    }

    // Stage 3 done: specs ingested (cumulative 0.65 of repo)
    await writeProgress(repoStageProgress(ri, 0.65));

    // CODEOWNERS ingestion — fetch `.github/CODEOWNERS` (or fallback paths),
    // parse, wipe-and-replace the RepoCodeowner rows for this repo in one
    // transaction. 404 across all candidates means the repo has no CODEOWNERS
    // file → wipe rules. Any other error preserves last-known-good (don't
    // erase rules on transient GitHub failures).
    try {
      let found: { sourcePath: string; rules: CodeownersRule[] } | null = null;
      for (const candidate of CODEOWNERS_CANDIDATES) {
        const parsed = await withEphemeralFetch(
          {
            orgId,
            jobId: String(job.id ?? ""),
            jobName: JOBS.INGEST_REPOS,
            provider: "github",
            resource: candidate,
          },
          () => getFileContentOrNull(token, owner!, ghRepo.name, candidate, ghRepo.default_branch),
          (content) =>
            content === null
              ? null
              : { sourcePath: candidate, rules: parseCodeowners(content) },
        );
        if (parsed) {
          found = parsed;
          break;
        }
      }
      await prisma.$transaction(async (tx) => {
        await tx.repoCodeowner.deleteMany({ where: { repoId: repo.id } });
        if (found && found.rules.length > 0) {
          await tx.repoCodeowner.createMany({
            data: found.rules.map((r, i) => ({
              orgId,
              repoId: repo.id,
              pattern: r.pattern,
              owners: r.owners,
              ruleOrder: i,
              sourcePath: found!.sourcePath,
            })),
          });
        }
      });
      logger.info(
        { repoId: repo.id, sourcePath: found?.sourcePath ?? null, ruleCount: found?.rules.length ?? 0 },
        "CODEOWNERS ingested",
      );
    } catch (err) {
      logger.warn({ err, repoId: repo.id }, "CODEOWNERS fetch failed; keeping previous rules");
    }

    // P1.2d — backfill RepoChangeEvent rows from recent commit history so
    // freshness has something to read for repos that haven't received push
    // webhooks yet. Failure is non-fatal — push webhooks will catch up.
    // Backfill walks up to 50 commits and may take ~30s; we thread an
    // onProgress callback so the dashboard spinner ticks during the walk
    // (otherwise progress sits at ~65% the whole time).
    try {
      const result = await backfillRepoChangeEvents(
        token,
        {
          id: repo.id,
          name: repo.name,
          fullName: repo.fullName,
          defaultBranch: repo.defaultBranch,
          orgId: repo.orgId,
        },
        {
          parentJob: job as Job<{ parentRequestId?: string | null }>,
          onProgress: async (fraction) => {
            await writeProgress(repoStageProgress(ri, 0.65 + fraction * 0.30));
          },
        },
      );
      if (result.inserted > 0 || result.alreadyPresent > 0) {
        logger.info({ repoId: repo.id, ...result }, "Backfilled RepoChangeEvent rows");
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), repoId: repo.id },
        "Backfill failed — push webhooks will catch up",
      );
    }

    // Stage 4 done: backfill complete (cumulative 0.95 of repo)
    await writeProgress(repoStageProgress(ri, 0.95));

    await prisma.repository.update({
      where: { id: repo.id },
      data: {
        fileCount,
        lastSyncedAt: new Date(),
        // GitHub-sync speedup #1 — record the HEAD we just successfully
        // ingested. The next refresh probes the current HEAD and compares
        // against this value to decide whether to skip. Writing at the END
        // (not the beginning) means a mid-ingest crash leaves the prior
        // value intact so the next attempt re-syncs cleanly. `null` probe
        // (e.g. probe failed, see above) means we keep the existing value.
        ...(currentHead ? { lastSyncedHeadSha: currentHead } : {}),
      },
    });

    logger.info({ repoId: repo.id, fileCount }, "Repo ingestion complete");

    // Update progress: 10% base + 70% spread across repos
    const repoProgress = 10 + Math.round(((ri + 1) / repos.length) * 70);
    await writeProgress(repoProgress);
  };

  // Win #7 — process repos in concurrent batches of REPO_CONCURRENCY.
  // Each batch waits for all members to settle before starting the next so
  // failures stay isolated and progress reporting stays bounded. The
  // sequential cold-start of 8 repos took ~9 min; with concurrency=3 it
  // drops to ~3-4 min.
  const REPO_CONCURRENCY = 3;
  for (let i = 0; i < repos.length; i += REPO_CONCURRENCY) {
    const chunk = repos.slice(i, i + REPO_CONCURRENCY);
    const results = await Promise.allSettled(
      chunk.map((ghRepo, chunkIdx) => processRepoIngest(ghRepo, i + chunkIdx)),
    );
    for (const [idx, result] of results.entries()) {
      if (result.status === "rejected") {
        logger.error(
          { err: result.reason, repo: chunk[idx]?.full_name },
          "Repo ingest threw unexpectedly under parallel batch",
        );
      }
    }
  }

  // Delete repos that are no longer accessible to this installation.
  // P1.2d — skip when scoped: if we're only re-syncing one repo (or only
  // the newly-added subset from "Manage access on GitHub → Sync now"),
  // the `repos` list contains a filtered subset, and a notIn cleanup
  // would wipe out every other repo in the org. The cleanup belongs to
  // the org-wide path only.
  //
  // Pre-fix bug (May 2026): scopedToRepoIds was honored but
  // scopedToGithubRepoIds wasn't. The "Add new repo + Sync now" flow
  // therefore filtered `repos` to ONLY the newly-added repo and then
  // deleteMany'd every other repo in the org — a complete data wipe
  // for users who clicked the obvious-looking button.
  if (!scopedToRepoIds && !scopedToGithubRepoIds) {
    const activeGithubRepoIds = repos.map((r) => BigInt(r.id));
    const deleted = await prisma.repository.deleteMany({
      where: { orgId, githubRepoId: { notIn: activeGithubRepoIds } },
    });
    if (deleted.count > 0) {
      logger.info({ orgId, deletedCount: deleted.count }, "Removed repos no longer accessible to installation");
    }
  }

  // Dispatch dependency extraction job
  await updateSyncJob(syncJobId, { progress: 85 });
  await job.updateProgress(80);
  logger.info({ orgId }, "GitHub ingestion done — dispatching extractDependencies");

  // The queue is available via the Worker's connection — re-queue via BullMQ
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const depQueue = new Queue("github-ingestion", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    defaultJobOptions: { attempts: 3, backoff: { type: "exponential", delay: 30_000 } },
  });
  // ATL-058: forward parentSyncJobId so the downstream chain
  // (extractDeps → buildArch → link → compute) keeps lineage to the
  // sync_jobs row this ingest is part of. The API route's
  // RefreshLifecycle.start() created the row before enqueueing this
  // job; we pass it through unchanged.
  await enqueue(depQueue, JOBS.EXTRACT_DEPENDENCIES, {
    orgId,
    ...(syncJobId ? { parentSyncJobId: syncJobId } : {}),
  }, {
    parentJob: job as Job<{ parentRequestId?: string | null }>,
    opts: {
      jobId: deriveJobId({
        jobName: JOBS.EXTRACT_DEPENDENCIES,
        orgId,
        triggerJobId: job.id ?? `ingestRepos:${orgId}`,
      }),
    },
  });
  await depQueue.close();

  logger.info({ orgId }, "GitHub ingestion complete");
}
