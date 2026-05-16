// S1.3 — shared helper for "given a set of changed file paths, which
// Confluence pages are affected?". Used by both:
//   • processWebhook (PR-merge path) — was inline at processWebhook.ts:65-75
//   • processPushEvent (push path)   — was missing entirely, causing the
//     "stale page sits at Fresh after a breaking commit" failure mode
//     from the Staff-Eng review.
//
// Returns deduplicated page IDs so the caller can enqueue COMPUTE_FRESHNESS
// once per affected page (the freshness queue + runWithOrgLock dedupe
// further if a burst of commits hits the same pages within a job-key
// window).

import type { PrismaClient } from "@prisma/client";

export interface AffectedPagesParams {
  prisma: PrismaClient;
  repoId: string;
  /** File paths that changed (PR file list OR push commit added/modified paths). */
  changedPaths: string[];
}

/**
 * Walks `changedPaths → File rows → DocCodeRef → page ids`. Returns the
 * unique set of Confluence page IDs that reference any of the changed
 * files. Empty array when no path matches a File record OR no docCodeRef
 * link exists — the caller should skip the COMPUTE_FRESHNESS enqueue in
 * that case to avoid wasted work.
 *
 * Note: `repoId` is org-scoped (every repo belongs to one org), so we
 * don't need an explicit orgId filter on the join — files and docs
 * are already constrained to the right tenant via the file→repo chain.
 */
export async function affectedPagesForCommit(
  params: AffectedPagesParams,
): Promise<string[]> {
  const { prisma, repoId, changedPaths } = params;
  if (changedPaths.length === 0) return [];

  const dbFiles = await prisma.file.findMany({
    where: { repoId, path: { in: changedPaths } },
    select: { id: true },
  });
  if (dbFiles.length === 0) return [];

  const fileIds = dbFiles.map((f) => f.id);
  const docRefs = await prisma.docCodeRef.findMany({
    where: { fileId: { in: fileIds } },
    select: { pageId: true },
  });
  return [...new Set(docRefs.map((r) => r.pageId))];
}
