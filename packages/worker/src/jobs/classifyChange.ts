import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  CATEGORY_WEIGHTS,
  JOBS,
  classifyPath,
  enqueue,
  deriveJobId,
  ClassifyChangePayloadSchema,
  type ClassifyChangePayload,
  type ExtractDocInRepoDiffPayload,
  type ExtractSpecDiffPayload,
} from "@antatlas/shared";
import { isLikelySpecPath } from "../parsers/openapi.js";
import { githubQueue } from "../queues.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("classifyChange");

// P1.2c / P1.3b — classify file changes and dispatch downstream signals.
//
// Two responsibilities:
//   1. Pure path → FileCategory mapping (idempotent ChangedFileSignal upserts).
//   2. For paths that match isLikelySpecPath under the api category, enqueue
//      extractSpecDiff with the event's parent/head SHA pair (P1.3b).
//
// Trust invariant: classifyChange itself never fetches external content.
// Even the SHA lookup is a single Prisma read of the event record. The
// spec-diff job (extractSpecDiff) does the actual GitHub fetch through
// withEphemeralFetch.

export async function classifyChange(job: Job<ClassifyChangePayload>) {
  const logger = sharedLogger("classifyChange", job);
  ClassifyChangePayloadSchema.parse(job.data); // ATL-016
  const { orgId, eventId, paths } = job.data;
  logger.info({ orgId, eventId, pathCount: paths.length }, "Classifying change paths");

  // Single DB read so we know the event's parent/head SHAs and repo for spec
  // diff dispatch. Skipping when the event isn't found — should not happen
  // in practice (classifyChange is enqueued only after an event upsert), but
  // a stale queue can outlive a deleted org.
  const event = await prisma.repoChangeEvent.findUnique({
    where: { id: eventId },
    select: { id: true, repoId: true, parentSha: true, commitSha: true },
  });

  let upserted = 0;
  let specDiffEnqueued = 0;
  let docDiffEnqueued = 0;

  for (const { path, changeKind } of paths) {
    const category = classifyPath(path);
    const weight = CATEGORY_WEIGHTS[category];

    await prisma.changedFileSignal.upsert({
      where: { eventId_filePath: { eventId, filePath: path } },
      create: {
        orgId,
        eventId,
        filePath: path,
        changeKind,
        category,
        weight,
      },
      // Stable on retry: classification is purely a function of the path
      // and the rule set; if the rule set changes, a follow-up reclassify
      // job (not yet built) would explicitly re-run.
      update: {},
      select: { id: true },
    });
    upserted++;

    // Spec-change pipeline: only enqueue when we have an event with both a
    // parent and a head SHA (the diff baseline). Branch creation pushes have
    // no parentSha yet — the next push that mutates the spec will catch it.
    if (
      category === "api" &&
      isLikelySpecPath(path) &&
      event &&
      event.parentSha &&
      event.repoId
    ) {
      const diffPayload: ExtractSpecDiffPayload = {
        orgId,
        repoId: event.repoId,
        eventId,
        specPath: path,
        beforeSha: event.parentSha,
        afterSha: event.commitSha,
      };
      await enqueue(githubQueue, JOBS.EXTRACT_SPEC_DIFF, diffPayload, {
        parentJob: job as Job<{ parentRequestId?: string | null }>,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.EXTRACT_SPEC_DIFF,
            orgId,
            eventId,
          }),
        },
      });
      specDiffEnqueued++;
    }

    // P2.3 — doc-in-repo diff pipeline. README/docs changes get a structural
    // fingerprint diff so reviewers see headings/links/code-blocks added or
    // removed without us retaining markdown bodies. Same parent+head SHA gate
    // as the spec-diff path. Removed files are signaled as well so evidence
    // pointers can render "this file was removed".
    if (category === "doc" && event && event.repoId) {
      const docPayload: ExtractDocInRepoDiffPayload = {
        orgId,
        repoId: event.repoId,
        eventId,
        filePath: path,
        beforeSha: event.parentSha,
        afterSha: event.commitSha,
        changeKind,
      };
      await enqueue(githubQueue, JOBS.EXTRACT_DOC_IN_REPO_DIFF, docPayload, {
        parentJob: job as Job<{ parentRequestId?: string | null }>,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.EXTRACT_DOC_IN_REPO_DIFF,
            orgId,
            eventId,
          }),
        },
      });
      docDiffEnqueued++;
    }
  }

  logger.info(
    { orgId, eventId, upserted, specDiffEnqueued, docDiffEnqueued },
    "Change paths classified",
  );
  return { upserted, specDiffEnqueued, docDiffEnqueued };
}
