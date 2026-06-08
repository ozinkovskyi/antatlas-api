import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  enqueue,
  deriveJobId,
  ProcessPRWebhookPayloadSchema,
  type ProcessPRWebhookPayload,
} from "@antatlas/shared";
import { getInstallationToken, getPRFiles } from "../integrations/github.client.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("processWebhook");

export async function process(job: Job<ProcessPRWebhookPayload>) {
  const logger = sharedLogger("processWebhook", job);
  ProcessPRWebhookPayloadSchema.parse(job.data); // ATL-016
  const { orgId, repoId, prNumber, prTitle, prAuthor, mergedAt } = job.data;
  logger.info({ orgId, repoId, prNumber }, "Processing PR webhook");

  const repo = await prisma.repository.findUniqueOrThrow({
    where: { id: repoId },
    include: { org: { include: { githubConnection: true } } },
  });

  const connection = repo.org.githubConnection;
  if (!connection) {
    logger.warn({ repoId }, "No GitHub connection found, skipping webhook");
    return;
  }

  const token = await getInstallationToken(Number(connection.installationId));
  const [owner] = repo.fullName.split("/");
  const changedFilesFromGH = await getPRFiles(token, owner!, repo.name, prNumber);

  // Find matching File records in DB
  const changedPaths = changedFilesFromGH.map((f) => f.filename);
  const dbFiles = await prisma.file.findMany({
    where: { repoId, path: { in: changedPaths } },
    include: { repo: { select: { orgId: true } } },
  });

  // Find affected service nodes
  const allNodes = await prisma.serviceNode.findMany({
    where: { orgId, repoId },
  });

  const affectedNodeIds = new Set<string>();
  for (const file of dbFiles) {
    for (const node of allNodes) {
      if (!node.basePath || file.path.startsWith(node.basePath)) {
        affectedNodeIds.add(node.id);
      }
    }
  }

  // Follow service edges downstream
  const downstreamNodeIds = new Set(affectedNodeIds);
  const edges = await prisma.serviceEdge.findMany({
    where: { sourceNodeId: { in: Array.from(affectedNodeIds) } },
  });
  for (const edge of edges) {
    downstreamNodeIds.add(edge.targetNodeId);
  }

  const affectedNodes = await prisma.serviceNode.findMany({
    where: { id: { in: Array.from(downstreamNodeIds) } },
    select: { id: true, name: true },
  });

  // Find affected Confluence pages
  const affectedFileIds = dbFiles.map((f) => f.id);
  const docRefs = await prisma.docCodeRef.findMany({
    where: { fileId: { in: affectedFileIds } },
    include: {
      page: {
        include: { freshnessScores: { orderBy: { computedAt: "desc" }, take: 1 } },
      },
    },
  });

  const uniquePageIds = [...new Set(docRefs.map((r) => r.pageId))];
  const affectedDocs = docRefs
    .filter((r, i, self) => self.findIndex((x) => x.pageId === r.pageId) === i)
    .map((r) => ({
      pageId: r.pageId,
      title: r.page.title,
      previousScore: r.page.freshnessScores[0]?.score ?? "fresh",
      newScore: "pending", // will be updated after re-scoring
    }));

  // Create TrailEvent
  await prisma.trailEvent.create({
    data: {
      orgId,
      repoId,
      prNumber,
      prTitle,
      prAuthor,
      prMergedAt: new Date(mergedAt),
      changedFiles: changedFilesFromGH,
      affectedServices: affectedNodes.map((n) => ({
        name: n.name,
        fileCount: dbFiles.filter((f) =>
          allNodes.find((node) => node.id === n.id && (!node.basePath || f.path.startsWith(node.basePath))),
        ).length,
      })),
      affectedDocs,
      blastRadius: downstreamNodeIds.size + uniquePageIds.length,
    },
  });

  // Re-compute freshness for affected pages
  if (uniquePageIds.length > 0) {
    const { Queue } = await import("bullmq");
    const { config } = await import("../config.js");
    const freshnessQueue = new Queue("freshness-computation", {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });
    await enqueue(
      freshnessQueue,
      JOBS.COMPUTE_FRESHNESS,
      { orgId, pageIds: uniquePageIds },
      {
        parentJob: job as Job<{ parentRequestId?: string | null }>,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.COMPUTE_FRESHNESS,
            orgId,
            triggerJobId: job.id ?? `processWebhook:${prNumber}`,
          }),
        },
      },
    );
    await freshnessQueue.close();
  }

  logger.info(
    { orgId, prNumber, blastRadius: downstreamNodeIds.size + uniquePageIds.length },
    "PR webhook processed",
  );
}
