import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  QUEUES,
  enqueue,
  deriveJobId,
  BuildArchitecturePayloadSchema,
  type BuildArchitecturePayload,
} from "@antatlas/shared";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("buildArchitecture");

const MONOREPO_DIRS = ["packages", "services", "apps", "modules", "libs"];

function detectServiceBasePaths(files: Array<{ path: string }>): Map<string, string[]> {
  const serviceMap = new Map<string, string[]>();

  for (const file of files) {
    const parts = file.path.split("/");
    if (parts.length >= 2) {
      // Check if top-level dir is a monorepo grouping dir
      const topDir = parts[0]!;
      if (MONOREPO_DIRS.includes(topDir) && parts.length >= 3) {
        const serviceName = parts[1]!;
        const key = `${topDir}/${serviceName}`;
        const existing = serviceMap.get(key) ?? [];
        existing.push(file.path);
        serviceMap.set(key, existing);
      }
    }
  }

  return serviceMap;
}

export async function process(job: Job<BuildArchitecturePayload>) {
  const logger = sharedLogger("buildArchitecture", job);
  BuildArchitecturePayloadSchema.parse(job.data); // ATL-016
  const { orgId, parentSyncJobId } = job.data;
  logger.info({ orgId }, "Starting architecture build");

  const repos = await prisma.repository.findMany({
    where: { orgId },
    include: {
      files: {
        select: { id: true, path: true, extension: true },
      },
    },
  });

  for (const repo of repos) {
    const servicePaths = detectServiceBasePaths(repo.files);

    if (servicePaths.size > 0) {
      // Monorepo: each top-level service dir = one ServiceNode
      for (const [basePath, files] of servicePaths) {
        const serviceName = `${repo.name}/${basePath.split("/")[1] ?? basePath}`;

        const node = await prisma.serviceNode.upsert({
          where: { orgId_name: { orgId, name: serviceName } },
          create: {
            orgId,
            name: serviceName,
            repoId: repo.id,
            basePath,
            fileCount: files.length,
            metadata: { repoFullName: repo.fullName, language: repo.language },
          },
          update: { fileCount: files.length, basePath },
        });

        logger.info({ nodeId: node.id, serviceName }, "Service node upserted");
      }
    } else {
      // Single-repo: the whole repo is one service
      const node = await prisma.serviceNode.upsert({
        where: { orgId_name: { orgId, name: repo.name } },
        create: {
          orgId,
          name: repo.name,
          repoId: repo.id,
          basePath: "",
          fileCount: repo.files.length,
          metadata: { repoFullName: repo.fullName, language: repo.language },
        },
        update: { fileCount: repo.files.length },
      });

      logger.info({ nodeId: node.id, serviceName: repo.name }, "Service node upserted");
    }
  }

  // Build service-level edges from file-level dependencies
  const allNodes = await prisma.serviceNode.findMany({
    where: { orgId },
    select: { id: true, name: true, repoId: true, basePath: true },
  });

  // Map file path prefix → node ID
  const fileToNodeId = new Map<string, string>();
  for (const node of allNodes) {
    for (const repo of repos) {
      if (repo.id !== node.repoId) continue;
      for (const file of repo.files) {
        if (!node.basePath || file.path.startsWith(node.basePath)) {
          fileToNodeId.set(file.id, node.id);
        }
      }
    }
  }

  // Get all dependencies and aggregate into service edges
  const deps = await prisma.dependency.findMany({
    where: {
      sourceFile: { repo: { orgId } },
    },
    select: { sourceFileId: true, targetFileId: true, dependencyType: true },
  });

  const edgeWeights = new Map<string, number>();
  for (const dep of deps) {
    const sourceNodeId = fileToNodeId.get(dep.sourceFileId);
    const targetNodeId = fileToNodeId.get(dep.targetFileId);
    if (!sourceNodeId || !targetNodeId || sourceNodeId === targetNodeId) continue;

    const key = `${sourceNodeId}|${targetNodeId}|${dep.dependencyType}`;
    edgeWeights.set(key, (edgeWeights.get(key) ?? 0) + 1);
  }

  for (const [key, weight] of edgeWeights) {
    const [sourceNodeId, targetNodeId, edgeType] = key.split("|") as [string, string, string];
    try {
      await prisma.serviceEdge.upsert({
        where: { sourceNodeId_targetNodeId_edgeType: { sourceNodeId, targetNodeId, edgeType } },
        create: { sourceNodeId, targetNodeId, edgeType, weight },
        update: { weight },
      });
    } catch {
      // Ignore
    }
  }

  // Compute healthScore per node: average freshness only of docs that link to
  // files inside this node's basePath. Org-wide aggregation would give every
  // node the same score regardless of which service the docs actually describe.
  for (const node of allNodes) {
    if (!node.repoId) continue;
    const fileWhere: { repoId: string; path?: { startsWith: string } } = { repoId: node.repoId };
    if (node.basePath) fileWhere.path = { startsWith: node.basePath };

    const docRefs = await prisma.docCodeRef.findMany({
      where: { file: fileWhere },
      include: { page: { include: { freshnessScores: { orderBy: { computedAt: "desc" }, take: 1 } } } },
    });

    const scoreMap = { fresh: 0, drifting: 1, stale: 2, dead: 3 };
    const scores = docRefs
      .flatMap((r) => r.page.freshnessScores)
      .map((s) => scoreMap[s.score as keyof typeof scoreMap] ?? 0);

    const avgScore = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
    const healthScore =
      avgScore < 0.5 ? "fresh" : avgScore < 1.5 ? "drifting" : avgScore < 2.5 ? "stale" : "dead";

    await prisma.serviceNode.update({ where: { id: node.id }, data: { healthScore } });
  }

  logger.info({ orgId, nodeCount: allNodes.length }, "Architecture build complete");

  // Re-link docs ↔ code now that repo data is fresh.
  // No-op if the org hasn't connected Confluence yet.
  const conf = await prisma.confluenceConnection.findUnique({ where: { orgId } });
  if (conf) {
    const { Queue } = await import("bullmq");
    const { config } = await import("../config.js");
    const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });
    // ATL-058: forward parentSyncJobId so the downstream chain's link +
    // compute can finish() the org-wide refresh row this build is part of.
    await enqueue(llmQueue, JOBS.LINK_DOCS_TO_CODE, {
      orgId,
      ...(parentSyncJobId ? { parentSyncJobId } : {}),
    }, {
      parentJob: job as Job<{ parentRequestId?: string | null }>,
      opts: {
        jobId: deriveJobId({
          jobName: JOBS.LINK_DOCS_TO_CODE,
          orgId,
          triggerJobId: job.id ?? `buildArchitecture:${orgId}`,
        }),
      },
    });
    await llmQueue.close();
    logger.info({ orgId }, "Dispatched link-docs-to-code after architecture build");
  }
}
