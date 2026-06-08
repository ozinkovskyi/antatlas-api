import type { Job } from "bullmq";
import { PrismaClient, Prisma } from "@prisma/client";
import {
  JOBS,
  ExtractSpecDiffPayloadSchema,
  type ExtractSpecDiffPayload,
} from "@antatlas/shared";
import { getInstallationToken, getFileContent } from "../integrations/github.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { diffSpecs } from "../parsers/specDiff.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("extractSpecDiff");

// P1.3b — diff a spec at parentSha vs. eventSha and emit SpecChangeSignal rows.
//
// Trust invariant: every raw-content fetch routes through withEphemeralFetch.
// The audited rows in SourceFetchAudit prove the read happened and recorded
// nothing else. Spec text never lives outside the wrapper closure.
//
// Idempotency: there is no unique constraint on SpecChangeSignal because a
// single (event, spec, changeType, pointer) tuple is exactly what we want
// to record once. Retries will currently produce duplicates if a job is
// re-run for the same event/specPath. Acceptable for Phase 1; tightened in
// P1.4 with a follow-up unique index when the shape stabilizes.

export async function extractSpecDiff(job: Job<ExtractSpecDiffPayload>) {
  const logger = sharedLogger("extractSpecDiff", job);
  ExtractSpecDiffPayloadSchema.parse(job.data); // ATL-016
  const { orgId, repoId, eventId, specPath, beforeSha, afterSha } = job.data;
  logger.info(
    { orgId, repoId, eventId, specPath, beforeSha, afterSha },
    "Extracting spec diff",
  );

  const repo = await prisma.repository.findUnique({
    where: { id: repoId },
    include: { org: { include: { githubConnection: true } } },
  });
  if (!repo || !repo.org.githubConnection) {
    logger.warn({ orgId, repoId }, "Repo or GitHub connection missing — skipping spec diff");
    return { entries: 0, skipped: "no-connection" as const };
  }

  const externalId = `${repo.fullName}:${specPath}`;
  const spec = await prisma.spec.findUnique({
    where: { orgId_source_externalId: { orgId, source: "openapi", externalId } },
    select: { id: true },
  });
  if (!spec) {
    // Spec not yet ingested by ingestRepos — skip rather than backfilling here.
    // ingestRepos will fetch + parse on its next pass; the next push after that
    // creates a real before-vs-after pair.
    logger.info({ orgId, externalId }, "Spec not yet ingested — skipping diff");
    return { entries: 0, skipped: "spec-not-found" as const };
  }

  const token = await getInstallationToken(Number(repo.org.githubConnection.installationId));
  const [owner] = repo.fullName.split("/");
  if (!owner) return { entries: 0, skipped: "no-owner" as const };

  const baseCtx = (sha: string) => ({
    orgId,
    jobId: String(job.id ?? ""),
    jobName: JOBS.EXTRACT_SPEC_DIFF,
    provider: "github" as const,
    resource: `${specPath}@${sha}`,
  });

  // Diff is computed *inside* the after-fetch processor so the before-content
  // is pulled inside the same control flow and dropped at function exit.
  const entries = await withEphemeralFetch(
    baseCtx(afterSha),
    () => getFileContent(token, owner, repo.name, specPath, afterSha),
    async (afterContent) => {
      let beforeContent: string | null = null;
      if (beforeSha) {
        try {
          beforeContent = await withEphemeralFetch(
            baseCtx(beforeSha),
            () => getFileContent(token, owner, repo.name, specPath, beforeSha),
            (raw) => raw,
          );
        } catch (err) {
          // Spec didn't exist at parent (e.g., new file) — treat as before=null.
          logger.info(
            { specPath, beforeSha, err: err instanceof Error ? err.message : String(err) },
            "before-spec fetch failed — treating as new spec",
          );
        }
      }
      return diffSpecs(beforeContent, afterContent, specPath);
    },
  );

  if (entries.length === 0) {
    logger.info({ orgId, eventId, specPath }, "No spec changes detected");
    return { entries: 0, skipped: false as const };
  }

  await prisma.specChangeSignal.createMany({
    data: entries.map((e) => ({
      orgId,
      eventId,
      specId: spec.id,
      changeType: e.changeType,
      pointer: e.pointer,
      before: (e.before ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      after: (e.after ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    })),
  });

  logger.info(
    { orgId, eventId, specPath, entries: entries.length },
    "Spec diff signals persisted",
  );
  return { entries: entries.length, skipped: false as const };
}
