// Operator script: enqueue a manual retry of `generate-doc-update-draft`
// for a single open DocUpdateProposal. Used when an org/proposal sits in a
// recoverable state (e.g. stale pre-L2 `macro-bearing` abstain) and we want
// the drafter to re-run with the current worker dist.
//
// Usage:
//   node --env-file=../../.env --import tsx/esm \
//        scripts/enqueue-drafter-retry.ts <proposalId>
//
// Or via pnpm:
//   pnpm --filter @antatlas/api exec tsx scripts/enqueue-drafter-retry.ts <id>
//
// Pre-flight: proposal must be `status='open'`. Aborts otherwise to avoid
// re-firing the drafter against a `superseded`/`applying`/`applied` row.
//
// Idempotency: the drafter de-dupes on (proposalId, sorted draftEventIds,
// sorted draftSignalIds) per system-design §B1, so re-running for the same
// payload is safe.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, QUEUES, type GenerateDocUpdateDraftPayload } from "@antatlas/shared";
import { config } from "../src/config.js";

/** Pre-flight validation input — just the columns we look at. Kept as a
 *  loose shape so tests don't need a real Prisma proposal row. */
export interface RetryCandidate {
  id: string;
  orgId: string;
  status: string;
}

/** Result of the pre-flight gate. Exported so the test suite can pin the
 *  exit-code contract without spinning up Prisma/Redis. */
export type RetryValidation =
  | { ok: true; orgId: string }
  | { ok: false; reason: "missing-arg"; exitCode: 1 }
  | { ok: false; reason: "not-found"; exitCode: 2 }
  | { ok: false; reason: "wrong-status"; exitCode: 3; status: string };

/** Validate CLI args + proposal row before enqueueing. Pure function so the
 *  exit-code contract can be tested without DB or Redis. */
export function validateRetryRequest(
  proposalIdArg: string | undefined,
  proposal: RetryCandidate | null,
): RetryValidation {
  if (!proposalIdArg) return { ok: false, reason: "missing-arg", exitCode: 1 };
  if (!proposal) return { ok: false, reason: "not-found", exitCode: 2 };
  if (proposal.status !== "open") {
    return { ok: false, reason: "wrong-status", exitCode: 3, status: proposal.status };
  }
  return { ok: true, orgId: proposal.orgId };
}

async function main() {
  const proposalId = process.argv[2];

  const prisma = new PrismaClient();
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });

  try {
    const proposal = proposalId
      ? await prisma.docUpdateProposal.findUnique({
          where: { id: proposalId },
          select: { id: true, orgId: true, status: true, draftError: true, draftedAt: true },
        })
      : null;

    const verdict = validateRetryRequest(proposalId, proposal);
    if (!verdict.ok) {
      switch (verdict.reason) {
        case "missing-arg":
          process.stderr.write("Usage: enqueue-drafter-retry.ts <proposalId>\n");
          break;
        case "not-found":
          process.stderr.write(`Proposal ${proposalId} not found.\n`);
          break;
        case "wrong-status":
          process.stderr.write(
            `Proposal ${proposalId} is status=${verdict.status} (not 'open'). Refusing to enqueue.\n`,
          );
          break;
      }
      process.exit(verdict.exitCode);
    }

    // Type narrowing: verdict.ok=true implies proposal !== null.
    if (!proposal) throw new Error("unreachable");

    process.stdout.write(
      `Proposal ${proposalId}: orgId=${proposal.orgId}, prior draftError=${proposal.draftError ?? "<none>"}, draftedAt=${proposal.draftedAt?.toISOString() ?? "<never>"}\n`,
    );

    const queue = new Queue(QUEUES.LLM_ANALYSIS, { connection: redis });
    const job = await queue.add(
      JOBS.GENERATE_DOC_UPDATE_DRAFT,
      { orgId: proposal.orgId, proposalId: proposal.id } satisfies GenerateDocUpdateDraftPayload,
      { removeOnComplete: true, removeOnFail: false },
    );
    process.stdout.write(`Enqueued BullMQ job id=${job.id} on queue=${QUEUES.LLM_ANALYSIS}.\n`);
    await queue.close();
  } finally {
    await prisma.$disconnect();
    await redis.quit();
  }
}

// Only run main() when executed as a script, NOT when imported by tests.
// import.meta.url comparison is the standard ESM entry-point check.
const isDirectRun = import.meta.url === `file://${process.argv[1]}`;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`enqueue-drafter-retry failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
