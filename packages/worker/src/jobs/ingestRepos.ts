import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { JOBS, SYNC_STATUS, type IngestReposPayload } from "@antatlas/shared";
import {
  getInstallationToken,
  listRepos,
  getFileTree,
  getFileCommits,
} from "../integrations/github.client.js";

const prisma = new PrismaClient();
const logger = pino({ name: "ingestRepos" });

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".txt"]);
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".java", ".rb", ".rs"]);

function getExtension(path: string): string | null {
  const lastDot = path.lastIndexOf(".");
  if (lastDot === -1) return null;
  return path.substring(lastDot).toLowerCase();
}

// Batch file commit fetching — only for key files to stay within rate limits
const COMMIT_FETCH_LIMIT = 500;

async function updateSyncJob(syncJobId: string | undefined, data: { progress?: number; status?: string; error?: string; completedAt?: Date }) {
  if (!syncJobId) return;
  try {
    await prisma.syncJob.update({ where: { id: syncJobId }, data });
  } catch { /* non-fatal */ }
}

export async function processGitHubIngestion(job: Job<IngestReposPayload>) {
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
  const { orgId, installationId, syncJobId } = job.data;

  await updateSyncJob(syncJobId, { progress: 5 });
  const token = await getInstallationToken(installationId);
  const repos = await listRepos(token);

  logger.info({ orgId, repoCount: repos.length }, "Fetched repo list");
  await updateSyncJob(syncJobId, { progress: 10 });

  for (let ri = 0; ri < repos.length; ri++) {
    const ghRepo = repos[ri];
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

    logger.info({ repoId: repo.id, fullName: ghRepo.full_name }, "Fetching file tree");

    let treeFiles;
    try {
      treeFiles = await getFileTree(token, owner!, ghRepo.name, ghRepo.default_branch);
    } catch (err) {
      logger.error({ err, repoId: repo.id }, "Failed to fetch file tree, skipping repo");
      continue;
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

    // Fetch commit dates for code files (limited to avoid rate limits)
    const codeFiles = treeFiles
      .filter((f) => {
        const ext = getExtension(f.path);
        return ext ? CODE_EXTENSIONS.has(ext) : false;
      })
      .slice(0, COMMIT_FETCH_LIMIT);

    for (const f of codeFiles) {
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

    await prisma.repository.update({
      where: { id: repo.id },
      data: { fileCount, lastSyncedAt: new Date() },
    });

    logger.info({ repoId: repo.id, fileCount }, "Repo ingestion complete");

    // Update progress: 10% base + 70% spread across repos
    const repoProgress = 10 + Math.round(((ri + 1) / repos.length) * 70);
    await updateSyncJob(syncJobId, { progress: repoProgress });
  }

  // Delete repos that are no longer accessible to this installation
  const activeGithubRepoIds = repos.map((r) => BigInt(r.id));
  const deleted = await prisma.repository.deleteMany({
    where: { orgId, githubRepoId: { notIn: activeGithubRepoIds } },
  });
  if (deleted.count > 0) {
    logger.info({ orgId, deletedCount: deleted.count }, "Removed repos no longer accessible to installation");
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
  await depQueue.add(JOBS.EXTRACT_DEPENDENCIES, { orgId });
  await depQueue.close();

  logger.info({ orgId }, "GitHub ingestion complete");
}
