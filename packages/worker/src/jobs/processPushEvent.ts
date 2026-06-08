import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  enqueue,
  deriveJobId,
  ProcessPushEventPayloadSchema,
  type ChangePathKind,
  type ClassifyChangePayload,
  type ProcessPushEventPayload,
  type PushCommit,
} from "@antatlas/shared";
import { webhookQueue, freshnessQueue } from "../queues.js";
import { affectedPagesForCommit } from "./affectedPagesForCommit.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("processPushEvent");

// P1.2b — push-event ingestion.
//
// One BullMQ job per push (delivered by the API webhook handler). For each
// commit in the push, write one RepoChangeEvent row. Idempotent on
// (orgId, repoId, commitSha) so GitHub's webhook retries don't duplicate.
//
// Trust invariant: this job touches only metadata. No file content, no diff,
// no full commit message body — the API trims the payload before enqueue and
// this code never calls back to GitHub.
//
// P1.2c: after each event upserts, enqueue one classifyChange job so the
// per-path FileCategory + weight signals materialize into ChangedFileSignal.

function commitToPaths(
  commit: PushCommit,
): Array<{ path: string; changeKind: ChangePathKind }> {
  const out: Array<{ path: string; changeKind: ChangePathKind }> = [];
  for (const path of commit.addedPaths) out.push({ path, changeKind: "added" });
  for (const path of commit.removedPaths) out.push({ path, changeKind: "removed" });
  for (const path of commit.modifiedPaths) out.push({ path, changeKind: "modified" });
  return out;
}

export async function processPushEvent(job: Job<ProcessPushEventPayload>) {
  const logger = sharedLogger("processPushEvent", job);
  ProcessPushEventPayloadSchema.parse(job.data); // ATL-016
  const { orgId, repoId, ref, commits } = job.data;
  logger.info(
    { orgId, repoId, ref, commitCount: commits.length, jobId: job.id },
    "Processing push event",
  );

  let processed = 0;
  let skipped = 0;
  let classifyEnqueued = 0;

  for (const commit of commits) {
    const authoredAt = new Date(commit.authoredAt);
    if (Number.isNaN(authoredAt.getTime())) {
      logger.warn(
        { commitSha: commit.sha, raw: commit.authoredAt },
        "Skipping commit with unparseable timestamp",
      );
      skipped++;
      continue;
    }

    // Idempotent on (orgId, repoId, commitSha). On webhook retry we leave
    // the original row untouched — the push payload is append-only and we
    // don't expect commit metadata to change after first insert.
    const event = await prisma.repoChangeEvent.upsert({
      where: {
        orgId_repoId_commitSha: { orgId, repoId, commitSha: commit.sha },
      },
      create: {
        orgId,
        repoId,
        commitSha: commit.sha,
        ref,
        parentSha: commit.parentSha,
        authorLogin: commit.authorLogin,
        authorName: commit.authorName,
        authoredAt,
        source: "push",
        prNumber: null,
        // P2.8 — commitKind is parsed at the route boundary; nullable so
        // pre-P2.8 payloads still upsert cleanly.
        commitKind: commit.commitKind ?? null,
        // S1.1 — commitHeadline is the trimmed (≤200 char) first line of
        // the original commit message, captured at the route boundary.
        // Read by computeFreshness when building the LLM summary input.
        commitHeadline: commit.commitHeadline ?? null,
      },
      update: {},
      select: { id: true },
    });

    processed++;

    const paths = commitToPaths(commit);
    if (paths.length > 0) {
      const classifyPayload: ClassifyChangePayload = {
        orgId,
        eventId: event.id,
        paths,
      };
      await enqueue(webhookQueue, JOBS.CLASSIFY_CHANGE, classifyPayload, {
        parentJob: job as Job<{ parentRequestId?: string | null }>,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.CLASSIFY_CHANGE,
            orgId,
            eventId: event.id,
          }),
        },
      });
      classifyEnqueued++;

      // K2 — keep `File.lastCommitDate` in sync with the new event so
      // downstream consumers that still read the per-file column (legacy
      // freshness score fallback, coverage-gaps, scout) see the recent
      // change too. Touched paths only — `removed` paths drop their
      // commit metadata via cascade when the row is later deleted by the
      // ingest reconcile pass; we don't try to update them here.
      //
      // Race protection: `lastCommitDate < authoredAt` guards an older
      // push that arrives after a newer one from overwriting fresher
      // metadata. updateMany with the date filter is atomic per row.
      //
      // Trust note: metadata only (date, sha, author login). Never the
      // commit body or path contents.
      const touchedPaths = [...commit.addedPaths, ...commit.modifiedPaths];
      if (touchedPaths.length > 0) {
        const result = await prisma.file.updateMany({
          where: {
            repoId,
            path: { in: touchedPaths },
            OR: [
              { lastCommitDate: null },
              { lastCommitDate: { lt: authoredAt } },
            ],
          },
          data: {
            lastCommitDate: authoredAt,
            lastCommitSha: commit.sha,
            lastCommitAuthor: commit.authorLogin ?? null,
          },
        });
        if (result.count > 0) {
          logger.info(
            { orgId, repoId, commitSha: commit.sha, filesBumped: result.count },
            "Bumped File.lastCommitDate for touched paths",
          );
        }
      }
    }
  }

  // S1.3 — push events now trigger targeted freshness recompute on the
  // pages whose linked code just changed. Before this, only PR merges
  // re-evaluated freshness (processWebhook.ts:107-114), so a direct
  // push to main could leave a doc sitting at "Fresh" indefinitely
  // despite a breaking commit having landed. Aggregate the touched
  // paths across all commits in this push, then enqueue ONE
  // COMPUTE_FRESHNESS job for the union of affected pages.
  const touchedPaths = new Set<string>();
  for (const commit of commits) {
    for (const p of commit.addedPaths) touchedPaths.add(p);
    for (const p of commit.modifiedPaths) touchedPaths.add(p);
    // `removedPaths` intentionally excluded — a removed file can't
    // reference a doc (the docCodeRef would already be stale, and the
    // ingest reconcile pass deletes the File row eventually).
  }
  const affectedPageIds = await affectedPagesForCommit({
    prisma,
    repoId,
    changedPaths: [...touchedPaths],
  });
  let freshnessEnqueued = 0;
  if (affectedPageIds.length > 0) {
    await enqueue(
      freshnessQueue,
      JOBS.COMPUTE_FRESHNESS,
      { orgId, pageIds: affectedPageIds },
      {
        parentJob: job as Job<{ parentRequestId?: string | null }>,
        opts: {
          jobId: deriveJobId({
            jobName: JOBS.COMPUTE_FRESHNESS,
            orgId,
            triggerJobId: job.id ?? `processPushEvent:${repoId}`,
          }),
        },
      },
    );
    freshnessEnqueued = affectedPageIds.length;
    logger.info(
      { orgId, repoId, pageIds: affectedPageIds, count: affectedPageIds.length },
      "Enqueued targeted freshness recompute for push-affected pages",
    );
  }

  logger.info(
    { orgId, repoId, ref, processed, skipped, classifyEnqueued, freshnessEnqueued, total: commits.length },
    "Push event processed",
  );

  return { processed, skipped, classifyEnqueued, freshnessEnqueued };
}
