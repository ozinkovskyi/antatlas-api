import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  enqueue,
  deriveJobId,
  ExtractDependenciesPayloadSchema,
  type ExtractDependenciesPayload,
} from "@antatlas/shared";
import { getParserForExtension } from "../parsers/treeSitter.js";
import { getInstallationToken, getFileContent } from "../integrations/github.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("extractDependencies");

const PARSEABLE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go"];

function resolveRelativeImport(sourcePath: string, importPath: string): string {
  if (!importPath.startsWith(".")) return importPath;

  const sourceDir = sourcePath.substring(0, sourcePath.lastIndexOf("/") + 1);
  const parts = (sourceDir + importPath).split("/");
  const resolved: string[] = [];

  for (const part of parts) {
    if (part === "..") {
      resolved.pop();
    } else if (part !== ".") {
      resolved.push(part);
    }
  }

  return resolved.join("/");
}

export async function processExtractDependencies(job: Job<ExtractDependenciesPayload>) {
  const logger = sharedLogger("extractDependencies", job);
  ExtractDependenciesPayloadSchema.parse(job.data); // ATL-016
  const { orgId, parentSyncJobId } = job.data;
  logger.info({ orgId }, "Starting dependency extraction");

  const repos = await prisma.repository.findMany({
    where: { orgId },
    include: {
      org: { include: { githubConnection: true } },
    },
  });

  for (const repo of repos) {
    const connection = repo.org.githubConnection;
    if (!connection) continue;

    // GitHub-sync speedup #11 — skip repos whose dependency graph is
    // already current. ingestRepos (Win #1) writes lastSyncedHeadSha
    // moments earlier in the same chain; if this stage already ran for
    // that exact HEAD (lastDepsExtractedHeadSha === lastSyncedHeadSha),
    // every file in the tree is byte-identical and the per-file content
    // fetch + parse loop would just re-derive the same edges. Skip the
    // whole repo. ~84% of the "Analyzing changes…" pill duration lives
    // in this stage's sequential per-file fetches; this skip closes the
    // re-run case where some repos didn't move.
    if (
      repo.lastSyncedHeadSha !== null &&
      repo.lastSyncedHeadSha === repo.lastDepsExtractedHeadSha
    ) {
      logger.info(
        { repoId: repo.id, fullName: repo.fullName, head: repo.lastSyncedHeadSha.slice(0, 7) },
        "Dependency graph already current for this HEAD — skipping extraction",
      );
      continue;
    }

    const token = await getInstallationToken(Number(connection.installationId));
    const [owner] = repo.fullName.split("/");

    const files = await prisma.file.findMany({
      where: {
        repoId: repo.id,
        extension: { in: PARSEABLE_EXTENSIONS },
      },
      select: { id: true, path: true, extension: true },
    });

    logger.info({ repoId: repo.id, fileCount: files.length }, "Extracting dependencies");

    // Build path → file ID index for this repo
    const pathToId = new Map<string, string>();
    for (const f of files) {
      pathToId.set(f.path, f.id);
    }

    // GitHub-sync speedup #12 — parallel per-file fetch+parse+upsert.
    // Pre-fix: sequential `for (file of files) { await fetch + parse + upsert }`
    // bottlenecked on ~100-200ms GitHub round-trips per file. For a
    // 200-file repo this was ~30s/repo of pure I/O wait. Post-fix: chunks
    // of CONCURRENCY=8 process in parallel — wall-time drops to
    // ~ceil(N/8) × ~150ms. Parser stays per-file (CPU-bound), DB upserts
    // stay per-dep within a file (different sourceFileIds → no PG
    // contention).
    //
    // Rate-limit budget: 7 repos × ~200 files = 1400 calls per ingest,
    // well under GitHub's 5000/hour installation cap.
    const FILE_CONCURRENCY = 8;
    const processFile = async (file: typeof files[number]): Promise<void> => {
      const parser = await getParserForExtension(file.extension ?? "");
      if (!parser) return;

      let imports: ReturnType<typeof parser>;
      try {
        imports = await withEphemeralFetch(
          {
            orgId,
            jobId: String(job.id ?? ""),
            jobName: JOBS.EXTRACT_DEPENDENCIES,
            provider: "github",
            resource: file.path,
          },
          () => getFileContent(token, owner!, repo.name, file.path),
          (content) => parser(content),
        );
      } catch {
        return;
      }
      const deps: Array<{ sourceFileId: string; targetFileId: string; dependencyType: string; rawImportPath: string }> = [];

      for (const { importPath } of imports) {
        // Skip external packages
        if (!importPath.startsWith(".") && !importPath.startsWith("@/") && !importPath.startsWith("~/")) {
          continue;
        }

        const resolved = resolveRelativeImport(file.path, importPath);

        // Try with and without extensions
        const candidates = [
          resolved,
          `${resolved}.ts`,
          `${resolved}.tsx`,
          `${resolved}/index.ts`,
          `${resolved}/index.tsx`,
          `${resolved}.js`,
          `${resolved}/index.js`,
        ];

        for (const candidate of candidates) {
          const targetId = pathToId.get(candidate);
          if (targetId && targetId !== file.id) {
            deps.push({
              sourceFileId: file.id,
              targetFileId: targetId,
              dependencyType: "import",
              rawImportPath: importPath,
            });
            break;
          }
        }
      }

      // Upsert dependency records
      for (const dep of deps) {
        try {
          await prisma.dependency.upsert({
            where: {
              sourceFileId_targetFileId_dependencyType: {
                sourceFileId: dep.sourceFileId,
                targetFileId: dep.targetFileId,
                dependencyType: dep.dependencyType,
              },
            },
            create: dep,
            update: { rawImportPath: dep.rawImportPath },
          });
        } catch {
          // Ignore unique constraint violations
        }
      }
    };

    for (let i = 0; i < files.length; i += FILE_CONCURRENCY) {
      const batch = files.slice(i, i + FILE_CONCURRENCY);
      await Promise.all(batch.map(processFile));
    }

    // Win #11 — record the HEAD we just extracted deps for. Written at
    // the END so a mid-run crash leaves the prior value intact and the
    // next attempt re-extracts. `lastSyncedHeadSha` is null in tests that
    // bypass the ingestRepos write, so guard that case.
    if (repo.lastSyncedHeadSha) {
      await prisma.repository.update({
        where: { id: repo.id },
        data: { lastDepsExtractedHeadSha: repo.lastSyncedHeadSha },
      });
    }

    logger.info({ repoId: repo.id }, "Dependency extraction complete for repo");
  }

  // Dispatch architecture build
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const archQueue = new Queue("architecture-build", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  // ATL-058: forward parentSyncJobId to keep chain lineage to the
  // sync_jobs row this run is part of. Downstream buildArchitecture
  // re-forwards to its linkDocsToCode enqueue.
  await enqueue(archQueue, JOBS.BUILD_ARCHITECTURE, {
    orgId,
    ...(parentSyncJobId ? { parentSyncJobId } : {}),
  }, {
    parentJob: job as Job<{ parentRequestId?: string | null }>,
    opts: {
      jobId: deriveJobId({
        jobName: JOBS.BUILD_ARCHITECTURE,
        orgId,
        triggerJobId: job.id ?? `extractDeps:${orgId}`,
      }),
    },
  });
  await archQueue.close();

  logger.info({ orgId }, "Dependency extraction complete");
}
