// F3 (F1) — production runner for the Confluence write-back worker.
//
// Adapter between BullMQ and the pure orchestrator. Constructs a real
// WriteProposalDraftContext with prisma + ConfluenceWriter (backed by
// the shared confluence.client). Like the drafter runner, this file
// stays small on purpose: the orchestrator is the testable unit.

import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";

import {
  JOBS,
  enqueue,
  deriveJobId,
  WriteProposalDraftToConfluencePayloadSchema,
  type WriteProposalDraftToConfluencePayload,
} from "@antatlas/shared";
import {
  getValidToken,
  getCurrentPageVersion,
  getExistingDraftRevision,
  updatePage,
} from "@antatlas/shared";

import { freshnessQueue } from "../queues.js";
import {
  writeProposalDraftToConfluence,
  type ConfluenceWriter,
} from "./writeProposalDraftToConfluence.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("writeProposalDraftToConfluence");

const productionConfluence: ConfluenceWriter = {
  getValidToken,
  getCurrentPageVersion,
  getExistingDraftRevision,
  updatePage,
};

export async function processWriteProposalDraft(
  job: Job<WriteProposalDraftToConfluencePayload>,
): Promise<void> {
  const logger = sharedLogger("writeProposalDraftToConfluence", job);
  WriteProposalDraftToConfluencePayloadSchema.parse(job.data); // ATL-016
  const { proposalId } = job.data;
  const outcome = await writeProposalDraftToConfluence(
    {
      prisma,
      confluence: productionConfluence,
      now: () => new Date(),
      logger,
      // Targeted recompute after a successful write so the dashboard
      // row flips off Critical without waiting for the next full
      // Confluence ingest. Mirrors the /mark-updated endpoint's last
      // step (freshness.ts:949-954).
      enqueueComputeFreshness: async (payload) => {
        // payload shape: { orgId, pageIds?: string[] } from the orchestrator.
        // Targeted single-page recompute when pageIds.length === 1 (the
        // mark-updated semantics); otherwise chain-hop keyed on this job.
        const onePage = payload.pageIds?.length === 1 ? payload.pageIds[0] : null;
        await enqueue(freshnessQueue, JOBS.COMPUTE_FRESHNESS, payload, {
          parentJob: job as Job<{ parentRequestId?: string | null }>,
          opts: {
            jobId: deriveJobId(
              onePage
                ? { jobName: JOBS.COMPUTE_FRESHNESS, orgId: payload.orgId, pageId: onePage }
                : {
                    jobName: JOBS.COMPUTE_FRESHNESS,
                    orgId: payload.orgId,
                    triggerJobId: job.id ?? `writeProposalDraft:${proposalId}`,
                  },
            ),
          },
        });
      },
    },
    proposalId,
  );
  logger.info({ jobId: job.id, ...outcome }, "writeback.finished");
}
