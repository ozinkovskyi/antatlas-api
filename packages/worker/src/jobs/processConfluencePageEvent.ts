import type { Job } from "bullmq";
import { PrismaClient, Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  extractStructuralFingerprint,
  JOBS,
  enqueue,
  deriveJobId,
  ProcessConfluencePageEventPayloadSchema,
  type ConfluencePageEventType,
  type ProcessConfluencePageEventPayload,
} from "@antatlas/shared";
import {
  getValidToken,
  getPageContent,
} from "../integrations/confluence.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { llmQueue } from "../queues.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("processConfluencePageEvent");

// P2.2 — react to a Confluence page-change webhook for one page.
//
// Flow:
//   1. Resolve our internal ConfluencePage row by (orgId, confluencePageId).
//      Brand-new pages may not yet exist in our DB — for now we drop those
//      and rely on the next manual sync to discover them. (Auto-discovery
//      would need a space-level subscription; not in this ticket.)
//   2. For removal-style events (page_removed, page_archived, page_trashed):
//      mark the row's status; do NOT fetch.
//   3. For update-style events (page_created, page_updated, page_restored):
//      ephemerally fetch the page body, recompute structuralFingerprint +
//      contentHash, persist. Raw body never leaves the processor.
//   4. Trigger a targeted re-link so freshness reflects the change without
//      waiting for the next manual sync.
//
// Idempotency: the same webhook delivered twice produces the same DB state.
// `occurredAt` from the payload is recorded but not currently used for
// out-of-order suppression (events arrive in-order in practice; if that
// changes, gate updates on `occurredAt > lastUpdatedAt`).

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

interface PageDigest {
  contentHash: string;
  fingerprint: ReturnType<typeof extractStructuralFingerprint>;
}

const REMOVAL_EVENTS = new Set<ConfluencePageEventType>([
  "page_removed",
  "page_archived",
  "page_trashed",
]);

export async function processConfluencePageEvent(
  job: Job<ProcessConfluencePageEventPayload>,
): Promise<{ updated: boolean; reason?: string }> {
  const logger = sharedLogger("processConfluencePageEvent", job);
  ProcessConfluencePageEventPayloadSchema.parse(job.data); // ATL-016
  const { orgId, confluencePageId, eventType, occurredAt } = job.data;

  // Find the page via space → orgId; we don't have a direct (orgId, pageId)
  // index because ConfluencePage is keyed on (spaceId, confluencePageId).
  const page = await prisma.confluencePage.findFirst({
    where: { confluencePageId, space: { orgId } },
    select: { id: true, spaceId: true },
  });
  if (!page) {
    logger.info(
      { orgId, confluencePageId, eventType },
      "Webhook for unknown page — skipping (next manual sync will discover it)",
    );
    return { updated: false, reason: "unknown_page" };
  }

  if (REMOVAL_EVENTS.has(eventType)) {
    const newStatus = eventType === "page_archived" ? "archived" : "removed";
    await prisma.confluencePage.update({
      where: { id: page.id },
      data: { status: newStatus, lastUpdatedAt: new Date(occurredAt) },
    });
    logger.info({ orgId, pageId: page.id, eventType, status: newStatus }, "Page status updated from webhook");
    return { updated: true };
  }

  // Update-style event: re-fetch ephemerally and recompute the digest.
  let digest: PageDigest | null;
  try {
    const conn = await getValidToken(orgId);
    digest = await withEphemeralFetch(
      {
        orgId,
        jobId: String(job.id ?? ""),
        jobName: JOBS.PROCESS_CONFLUENCE_PAGE_EVENT,
        provider: "confluence",
        resource: confluencePageId,
      },
      () => getPageContent(conn.cloudId, confluencePageId, conn.token),
      (raw): PageDigest | null => {
        if (!raw) return null;
        return {
          contentHash: hashContent(raw),
          fingerprint: extractStructuralFingerprint(raw),
        };
      },
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), orgId, confluencePageId },
      "Failed to fetch page on webhook — leaving DB row untouched",
    );
    return { updated: false, reason: "fetch_failed" };
  }

  if (!digest) {
    logger.info({ orgId, pageId: page.id }, "Empty body returned from Confluence — skipping write");
    return { updated: false, reason: "empty_body" };
  }

  await prisma.confluencePage.update({
    where: { id: page.id },
    data: {
      contentHash: digest.contentHash,
      structuralFingerprint: digest.fingerprint as unknown as Prisma.InputJsonValue,
      status: eventType === "page_restored" ? "current" : undefined,
      lastUpdatedAt: new Date(occurredAt),
    },
  });

  // Targeted re-link so freshness reflects the change immediately. The
  // payload deliberately omits parentSyncJobId — this is a side-channel
  // run, not part of an org-wide refresh chain. wrapWithLifecycle in the
  // downstream handler will see no chain row id and skip every lifecycle
  // write, exactly matching the pre-ATL-058 side-channel contract.
  await enqueue(
    llmQueue,
    JOBS.LINK_DOCS_TO_CODE,
    { orgId, pageIds: [page.id] },
    {
      parentJob: job as Job<{ parentRequestId?: string | null }>,
      opts: {
        jobId: deriveJobId({
          jobName: JOBS.LINK_DOCS_TO_CODE,
          orgId,
          triggerJobId: job.id ?? `processConfluencePageEvent:${page.id}`,
        }),
      },
    },
  );

  logger.info({ orgId, pageId: page.id, eventType }, "Page fingerprint refreshed from webhook");
  return { updated: true };
}
