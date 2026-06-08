import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  diffStructuralFingerprints,
  extractStructuralFingerprint,
  fingerprintDiffIsEmpty,
  JOBS,
  ExtractDocInRepoDiffPayloadSchema,
  type ExtractDocInRepoDiffPayload,
} from "@antatlas/shared";
import { getInstallationToken, getFileContent } from "../integrations/github.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("extractDocInRepoDiff");

// P2.3 — diff a doc-in-repo file (README.md, docs/**) at parentSha vs.
// headSha and emit a single DocInRepoChangeSignal with the structural
// delta (headings/links added/removed, code-block counts changed).
//
// Trust invariant: every raw fetch goes through withEphemeralFetch.
// Markdown body never leaves the processor closure; we keep only the
// fingerprint set differences. Mirrors extractSpecDiff (P1.3b).
//
// Idempotency: the @@unique([eventId, filePath]) constraint on
// DocInRepoChangeSignal lets us upsert safely.

export async function extractDocInRepoDiff(job: Job<ExtractDocInRepoDiffPayload>) {
  const logger = sharedLogger("extractDocInRepoDiff", job);
  ExtractDocInRepoDiffPayloadSchema.parse(job.data); // ATL-016
  const { orgId, repoId, eventId, filePath, beforeSha, afterSha, changeKind } = job.data;
  logger.info(
    { orgId, repoId, eventId, filePath, beforeSha, afterSha, changeKind },
    "Extracting doc-in-repo diff",
  );

  // Removed-file diffs would need to fetch the parent only — outside scope
  // for now; record the changeKind and an empty delta so the row exists
  // and can be referenced from evidence.
  if (changeKind === "removed") {
    await upsertSignal(orgId, eventId, filePath, "removed", emptyDelta());
    return { signalsWritten: 1, skipped: false as const };
  }

  const repo = await prisma.repository.findUnique({
    where: { id: repoId },
    include: { org: { include: { githubConnection: true } } },
  });
  if (!repo || !repo.org.githubConnection) {
    logger.warn({ orgId, repoId }, "Repo or GitHub connection missing — skipping doc diff");
    return { signalsWritten: 0, skipped: "no-connection" as const };
  }

  const [owner] = repo.fullName.split("/");
  if (!owner) return { signalsWritten: 0, skipped: "no-owner" as const };

  const token = await getInstallationToken(Number(repo.org.githubConnection.installationId));
  const baseCtx = (sha: string) => ({
    orgId,
    jobId: String(job.id ?? ""),
    jobName: JOBS.EXTRACT_DOC_IN_REPO_DIFF,
    provider: "github" as const,
    resource: `${filePath}@${sha}`,
  });

  // Inner-fetch pattern (mirrors extractSpecDiff): pull the after first,
  // then optionally pull the before inside the same processor so the diff
  // is computed before the closure exits and both raw strings are dropped.
  const delta = await withEphemeralFetch(
    baseCtx(afterSha),
    () => getFileContent(token, owner, repo.name, filePath, afterSha),
    async (afterContent) => {
      const afterFp = extractStructuralFingerprint(afterContent);
      let beforeFp: ReturnType<typeof extractStructuralFingerprint> | null = null;
      if (beforeSha) {
        try {
          beforeFp = await withEphemeralFetch(
            baseCtx(beforeSha),
            () => getFileContent(token, owner, repo.name, filePath, beforeSha),
            (raw) => extractStructuralFingerprint(raw),
          );
        } catch (err) {
          // File didn't exist at parent (e.g., ADDED in this commit). Treat
          // before as empty so the diff lists everything-as-added.
          logger.info(
            { filePath, beforeSha, err: err instanceof Error ? err.message : String(err) },
            "before-doc fetch failed — treating as new file",
          );
        }
      }
      return diffStructuralFingerprints(beforeFp, afterFp);
    },
  );

  if (fingerprintDiffIsEmpty(delta)) {
    logger.info({ orgId, eventId, filePath }, "Doc structurally unchanged — no signal written");
    return { signalsWritten: 0, skipped: false as const };
  }

  await upsertSignal(orgId, eventId, filePath, changeKind, delta);
  logger.info({ orgId, eventId, filePath, ...summarize(delta) }, "Doc-in-repo signal persisted");
  return { signalsWritten: 1, skipped: false as const };
}

function emptyDelta() {
  return {
    headingsAdded: [],
    headingsRemoved: [],
    linksAdded: [],
    linksRemoved: [],
    codeBlocksAdded: 0,
    codeBlocksRemoved: 0,
  };
}

function summarize(d: ReturnType<typeof diffStructuralFingerprints>) {
  return {
    headingsAdded: d.headingsAdded.length,
    headingsRemoved: d.headingsRemoved.length,
    linksAdded: d.linksAdded.length,
    linksRemoved: d.linksRemoved.length,
    codeBlocksAdded: d.codeBlocksAdded,
    codeBlocksRemoved: d.codeBlocksRemoved,
  };
}

async function upsertSignal(
  orgId: string,
  eventId: string,
  filePath: string,
  changeKind: "added" | "removed" | "modified" | "renamed",
  delta: ReturnType<typeof diffStructuralFingerprints>,
) {
  await prisma.docInRepoChangeSignal.upsert({
    where: { eventId_filePath: { eventId, filePath } },
    create: {
      orgId,
      eventId,
      filePath,
      changeKind,
      headingsAdded: delta.headingsAdded,
      headingsRemoved: delta.headingsRemoved,
      linksAdded: delta.linksAdded,
      linksRemoved: delta.linksRemoved,
      codeBlocksAdded: delta.codeBlocksAdded,
      codeBlocksRemoved: delta.codeBlocksRemoved,
    },
    update: {
      changeKind,
      headingsAdded: delta.headingsAdded,
      headingsRemoved: delta.headingsRemoved,
      linksAdded: delta.linksAdded,
      linksRemoved: delta.linksRemoved,
      codeBlocksAdded: delta.codeBlocksAdded,
      codeBlocksRemoved: delta.codeBlocksRemoved,
    },
  });
}
