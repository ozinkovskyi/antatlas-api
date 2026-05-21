// Operator script: re-publish proposals that were applied under the OLD
// draft semantics. Before 2026-05-21 the writeback PUT'd Confluence with
// `status: "draft"`, which created an unpublished draft revision and
// left the live page's `version.when` stuck at the pre-Approve value.
// The dashboard then re-flagged those rows as stale on every sync.
//
// This script finds every `status='applied'` proposal whose target page
// is still pointing to a pre-`appliedAt` revision and re-runs the PUT —
// this time with `status: "current"` so the page actually publishes.
//
// Usage:
//   node --env-file=.env --import tsx/esm \
//        scripts/republish-applied-proposals.ts
//   node --env-file=.env --import tsx/esm \
//        scripts/republish-applied-proposals.ts --apply
//
// Default is dry-run. Idempotent — running again after --apply finds
// zero candidates because `lastUpdatedAt` is now > `appliedAt`.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  JOBS,
  QUEUES,
  getValidToken,
  getCurrentPageVersion,
  getExistingDraftRevision,
  updatePage,
} from "@antatlas/shared";
import { config } from "../src/config.js";

// Confluence's v2 PUT /pages/{id} routes to the existing DRAFT revision
// (NOT the published one) when a draft sits on top of the page — even
// when our body says status="current". Drafts always live at version=1
// so a published-style PUT (status=current, version=published+1) fails
// with 400 "DRAFT pages do not support multiple versions". Recovery
// path: delete the draft first, then PUT current.
//
// Exported for unit testing — this is a destructive Confluence call and
// the URL composition / status handling must be locked.
export interface DeleteDraftResult {
  ok: boolean;
  status: number;
  errorBody: string | null;
}

export async function deleteDraftRevision(
  cloudId: string,
  pageId: string,
  token: string,
): Promise<DeleteDraftResult> {
  // `?status=draft&purge=true` — `status=draft` scopes the DELETE to
  // the draft revision (without it, the entire page is deleted).
  // `purge=true` immediately removes the draft instead of trashing it
  // (which keeps the draft state and would re-fire the same 400).
  const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/api/v2/pages/${pageId}?status=draft&purge=true`;
  const resp = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!resp.ok && resp.status !== 404) {
    const body = await resp.text();
    return { ok: false, status: resp.status, errorBody: body };
  }
  // 404 is fine — no draft existed, nothing to delete.
  return { ok: true, status: resp.status, errorBody: null };
}

/** Loose proposal+page+token row used by the candidate selector. Kept
 *  abstract so tests don't depend on the Prisma row shape. */
export interface RepublishRow {
  proposalId: string;
  orgId: string;
  status: string;
  appliedAt: Date | null;
  draftBody: string | null;
  pageExternalId: string; // Confluence page id
  pageInternalId: string; // our DB id
  pageLastUpdatedAt: Date | null;
}

export interface RepublishCandidate {
  proposalId: string;
  orgId: string;
  draftBody: string;
  pageExternalId: string;
  pageInternalId: string;
  /** Pre-recovery local timestamp. Recorded for the dry-run report. */
  staleLastUpdatedAt: Date;
  appliedAt: Date;
}

/** Pure selector: rows that need republishing. A row qualifies when:
 *    - status === 'applied'
 *    - appliedAt is set (otherwise we can't reason about ordering)
 *    - draftBody is present (we need a body to PUT)
 *    - pageLastUpdatedAt < appliedAt (the live Confluence page never
 *      caught up — the draft semantic gap is real for this row)
 *  Exported for testing. */
export function selectRepublishCandidates(
  rows: RepublishRow[],
): RepublishCandidate[] {
  const out: RepublishCandidate[] = [];
  for (const r of rows) {
    if (r.status !== "applied") continue;
    if (!r.appliedAt) continue;
    if (!r.draftBody) continue;
    if (!r.pageLastUpdatedAt) continue;
    if (r.pageLastUpdatedAt.getTime() >= r.appliedAt.getTime()) continue;
    out.push({
      proposalId: r.proposalId,
      orgId: r.orgId,
      draftBody: r.draftBody,
      pageExternalId: r.pageExternalId,
      pageInternalId: r.pageInternalId,
      staleLastUpdatedAt: r.pageLastUpdatedAt,
      appliedAt: r.appliedAt,
    });
  }
  return out;
}

/** Human-readable summary of one candidate, used by both dry-run output
 *  and per-row apply logging. Exported for testing the exact format. */
export function formatCandidate(c: RepublishCandidate): string {
  const driftMs = c.appliedAt.getTime() - c.staleLastUpdatedAt.getTime();
  const driftDays = Math.floor(driftMs / (24 * 60 * 60 * 1000));
  return `${c.proposalId}  page=${c.pageExternalId}  drift=${driftDays}d  applied=${c.appliedAt.toISOString()}`;
}

async function main() {
  const apply = process.argv.includes("--apply");

  const prisma = new PrismaClient();
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });

  try {
    const rows = await prisma.docUpdateProposal.findMany({
      where: { status: "applied" },
      select: {
        id: true,
        orgId: true,
        status: true,
        appliedAt: true,
        draftBody: true,
        match: {
          select: {
            docSource: {
              select: {
                externalId: true,
                confluencePage: {
                  select: { id: true, lastUpdatedAt: true },
                },
              },
            },
          },
        },
      },
    });

    const populated: RepublishRow[] = rows
      .filter((r) => r.match?.docSource?.confluencePage)
      .map((r) => ({
        proposalId: r.id,
        orgId: r.orgId,
        status: r.status,
        appliedAt: r.appliedAt,
        draftBody: r.draftBody,
        pageExternalId: r.match!.docSource!.externalId,
        pageInternalId: r.match!.docSource!.confluencePage!.id,
        pageLastUpdatedAt: r.match!.docSource!.confluencePage!.lastUpdatedAt,
      }));

    const candidates = selectRepublishCandidates(populated);

    process.stdout.write(
      `Found ${candidates.length} applied proposal(s) needing republish:\n`,
    );
    if (candidates.length === 0) {
      process.stdout.write("  (none — every applied row is healthy)\n");
      return;
    }
    for (const c of candidates) {
      process.stdout.write(`  ${formatCandidate(c)}\n`);
    }

    if (!apply) {
      process.stdout.write(
        "\n(dry-run — pass --apply to actually publish to Confluence)\n",
      );
      return;
    }

    const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });

    let succeeded = 0;
    let failed = 0;
    for (const c of candidates) {
      try {
        const auth = await getValidToken(c.orgId);
        const versionResult = await getCurrentPageVersion(
          auth.cloudId,
          c.pageExternalId,
          auth.token,
        );
        if (!versionResult.ok) {
          process.stdout.write(
            `  ✗ ${c.proposalId}  getCurrentPageVersion ${versionResult.status} — skipping\n`,
          );
          failed += 1;
          continue;
        }
        if (versionResult.pageStatus !== "current") {
          process.stdout.write(
            `  ✗ ${c.proposalId}  page is ${versionResult.pageStatus} — skipping\n`,
          );
          failed += 1;
          continue;
        }

        // Probe + clear any existing draft revision sitting on top of
        // the published page. Without this, Confluence routes our
        // status="current" PUT to the draft, fails with version=1
        // mismatch, and the recovery is no-op.
        const draftProbe = await getExistingDraftRevision(
          auth.cloudId,
          c.pageExternalId,
          auth.token,
        );
        if (draftProbe.exists) {
          const del = await deleteDraftRevision(
            auth.cloudId,
            c.pageExternalId,
            auth.token,
          );
          if (!del.ok) {
            const detail = del.errorBody?.slice(0, 200) ?? "(no body)";
            process.stdout.write(
              `  ✗ ${c.proposalId}  deleteDraft ${del.status} — ${detail}\n`,
            );
            failed += 1;
            continue;
          }
          process.stdout.write(
            `  · ${c.proposalId}  cleared existing draft (${del.status})\n`,
          );
        }
        const writeResult = await updatePage(
          auth.cloudId,
          c.pageExternalId,
          versionResult.title,
          c.draftBody,
          versionResult.version,
          auth.token,
          {
            versionMessage: `Re-published by AntAtlas recovery (proposal ${c.proposalId})`,
            throwOnError: false,
          },
        );
        if (!writeResult.ok) {
          const detail = writeResult.errorBody?.slice(0, 300) ?? "(no body)";
          process.stdout.write(
            `  ✗ ${c.proposalId}  updatePage ${writeResult.status} — ${detail}\n`,
          );
          failed += 1;
          continue;
        }
        // Bump local lastUpdatedAt + enqueue recompute so the dashboard
        // reflects the change before the next Confluence ingest.
        const now = new Date();
        await prisma.confluencePage.update({
          where: { id: c.pageInternalId },
          data: { lastUpdatedAt: now },
        });
        await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, {
          orgId: c.orgId,
          pageIds: [c.pageInternalId],
        });
        process.stdout.write(`  ✓ ${c.proposalId}  published + bumped\n`);
        succeeded += 1;
      } catch (err) {
        process.stdout.write(
          `  ✗ ${c.proposalId}  ${err instanceof Error ? err.message : String(err)}\n`,
        );
        failed += 1;
      }
    }
    await freshnessQueue.close();
    process.stdout.write(
      `\nRepublished ${succeeded}/${candidates.length} (${failed} failed).\n`,
    );
  } finally {
    await prisma.$disconnect();
    await redis.quit();
  }
}

const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("republish-applied-proposals.ts");
if (isMain) {
  void main().catch((err) => {
    process.stderr.write(
      `Republish failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
