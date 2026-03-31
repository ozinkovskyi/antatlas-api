import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { JOBS, type IngestConfluencePayload } from "@antatlas/shared";
import { getValidToken, listSpaces, listPages } from "../integrations/confluence.client.js";
import { createHash } from "node:crypto";

const prisma = new PrismaClient();
const logger = pino({ name: "ingestConfluence" });

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function process(job: Job<IngestConfluencePayload>) {
  const { orgId } = job.data;
  logger.info({ orgId }, "Starting Confluence ingestion");

  const { token, cloudId } = await getValidToken(orgId);
  const spaces = await listSpaces(cloudId, token);
  logger.info({ orgId, spaceCount: spaces.length }, "Fetched Confluence spaces");

  for (const space of spaces) {
    const dbSpace = await prisma.confluenceSpace.upsert({
      where: { orgId_confluenceSpaceId: { orgId, confluenceSpaceId: space.id } },
      create: { orgId, confluenceSpaceId: space.id, key: space.key, name: space.name, type: space.type },
      update: { name: space.name, type: space.type },
    });

    let pages;
    try {
      pages = await listPages(cloudId, space.id, token);
    } catch (err) {
      logger.error({ err, spaceKey: space.key }, "Failed to list pages, skipping space");
      continue;
    }

    logger.info({ spaceKey: space.key, pageCount: pages.length }, "Upserting pages");

    const BATCH_SIZE = 50;
    for (let i = 0; i < pages.length; i += BATCH_SIZE) {
      const batch = pages.slice(i, i + BATCH_SIZE);
      await prisma.$transaction(
        batch.map((page) => {
          const contentHash = page.body?.storage?.value
            ? hashContent(page.body.storage.value)
            : undefined;
          const lastUpdatedAt = page.version.createdAt ? new Date(page.version.createdAt) : undefined;

          return prisma.confluencePage.upsert({
            where: { spaceId_confluencePageId: { spaceId: dbSpace.id, confluencePageId: page.id } },
            create: {
              spaceId: dbSpace.id,
              confluencePageId: page.id,
              title: page.title,
              contentHash,
              lastUpdatedAt,
              parentPageId: page.parentId,
              status: page.status,
            },
            update: { title: page.title, contentHash, lastUpdatedAt, parentPageId: page.parentId, status: page.status },
          });
        }),
      );
    }
  }

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { lastSyncedAt: new Date() },
  });

  // Dispatch link-docs-to-code job
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const llmQueue = new Queue("llm-analysis", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  await llmQueue.add(JOBS.LINK_DOCS_TO_CODE, { orgId });
  await llmQueue.close();

  logger.info({ orgId }, "Confluence ingestion complete");
}
