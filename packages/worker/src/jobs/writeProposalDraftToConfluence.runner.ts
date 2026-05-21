// F3 (F1) — production runner for the Confluence write-back worker.
//
// Adapter between BullMQ and the pure orchestrator. Constructs a real
// WriteProposalDraftContext with prisma + ConfluenceWriter (backed by
// the shared confluence.client). Like the drafter runner, this file
// stays small on purpose: the orchestrator is the testable unit.

import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";

import { JOBS, type WriteProposalDraftToConfluencePayload } from "@antatlas/shared";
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

const prisma = new PrismaClient();
const logger = pino({ name: "writeProposalDraftToConfluence" });

const productionConfluence: ConfluenceWriter = {
  getValidToken,
  getCurrentPageVersion,
  getExistingDraftRevision,
  updatePage,
};

export async function processWriteProposalDraft(
  job: Job<WriteProposalDraftToConfluencePayload>,
): Promise<void> {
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
        await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, payload);
      },
    },
    proposalId,
  );
  logger.info({ jobId: job.id, ...outcome }, "writeback.finished");
}
