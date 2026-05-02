import type { Job } from "bullmq";
import { PrismaClient, Prisma } from "@prisma/client";
import pino from "pino";
import {
  JOBS,
  extractStructuralFingerprint,
  type IngestConfluencePayload,
} from "@antatlas/shared";
import { getValidToken, listSpaces, listPages, getPageContent } from "../integrations/confluence.client.js";
import { mapConfluencePageToDocSource } from "../integrations/docSource.mapper.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { createHash } from "node:crypto";

const prisma = new PrismaClient();
const logger = pino({ name: "ingestConfluence" });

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

export async function process(job: Job<IngestConfluencePayload>) {
  const { orgId } = job.data;
  logger.info({ orgId }, "Starting Confluence ingestion");

  // Mark sync stage
  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { syncStage: "ingesting", syncStartedAt: new Date(), syncFinishedAt: null, syncError: null },
  });

  try {
    return await runIngest(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // B5.5: if the connection row was deleted between dispatch and execution
    // (rare but possible — user disconnects Confluence mid-sync), the update
    // throws RecordNotFound and masks the original error from BullMQ's retry
    // log. Mirror the guard already used in linkDocsToCode/computeFreshness
    // so the original `err` is what surfaces.
    await prisma.confluenceConnection.update({
      where: { orgId },
      data: { syncStage: "done", syncFinishedAt: new Date(), syncError: message },
    }).catch(() => {});
    throw err;
  }
}

async function runIngest(job: Job<IngestConfluencePayload>) {
  const { orgId } = job.data;
  const { token, cloudId, siteUrl } = await getValidToken(orgId);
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
            }
          }

          const fingerprintInput = digest
            ? (digest.fingerprint as unknown as Prisma.InputJsonValue)
            : undefined;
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
              lastUpdatedAt,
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
        }),
      );
    }
  }

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { lastSyncedAt: new Date(), syncStage: "linking" },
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
