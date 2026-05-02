import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import {
  reapRetention,
  reapStuckSyncs,
  reapStuckSyncJobs,
} from "@antatlas/shared";

const prisma = new PrismaClient();
const logger = pino({ name: "reapRetention" });

// P2.7 — nightly sweep that applies per-org retention TTLs to:
//   • RepoChangeEvent (default 365d)
//   • TrailEvent (default 365d)
//   • SourceFetchAudit (default 90d)
//   • MatchDecisionLog (default indefinite — only deletes when the org
//     opts in to a finite TTL)
//
// Schedule: 03:00 UTC daily (one hour after the GitHub nightly sync at
// 02:00 UTC — separate window so a slow nightly sync can't push the
// reaper into a contention spike).
//
// Per-org loop: load every org with at least one of the relevant tables.
// We re-resolve settings on every iteration so a TTL change applied
// mid-sweep takes effect on the next org.

export async function processReapRetention(_job: Job): Promise<{
  orgsSwept: number;
  totalDeleted: { repoChangeEvent: number; trailEvent: number; sourceFetchAudit: number; matchDecisionLog: number };
  stuckSyncsReaped: number;
  stuckSyncJobsReaped: number;
}> {
  // P3.B.4 — defense in depth: even if the worker hasn't restarted in 24h,
  // the nightly retention sweep also runs the stuck-sync reapers. Boot-time
  // is the primary path; this is the fallback for long-running deploys.
  let stuckSyncsReaped = 0;
  let stuckSyncJobsReaped = 0;
  try {
    stuckSyncsReaped = (await reapStuckSyncs(prisma)).reaped;
    stuckSyncJobsReaped = (await reapStuckSyncJobs(prisma)).reaped;
    if (stuckSyncsReaped + stuckSyncJobsReaped > 0) {
      logger.warn(
        { stuckSyncsReaped, stuckSyncJobsReaped },
        "Nightly stuck-sync sweep reaped abandoned rows",
      );
    }
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "Nightly stuck-sync sweep failed — continuing with retention sweep",
    );
  }

  const orgs = await prisma.organization.findMany({ select: { id: true } });
  const totals = { repoChangeEvent: 0, trailEvent: 0, sourceFetchAudit: 0, matchDecisionLog: 0 };

  for (const org of orgs) {
    const settings = await prisma.organizationSettings.findUnique({ where: { orgId: org.id } });
    // P3.B.7 — capture timing + outcome around each per-org reap so we
    // can persist a RetentionSweepRun row regardless of success/failure.
    // The Settings → Data retention panel reads the most recent row.
    const startedAt = new Date();
    try {
      const r = await reapRetention(prisma, org.id, settings);
      totals.repoChangeEvent += r.repoChangeEventDeleted;
      totals.trailEvent += r.trailEventDeleted;
      totals.sourceFetchAudit += r.sourceFetchAuditDeleted;
      totals.matchDecisionLog += r.matchDecisionLogDeleted;
      if (
        r.repoChangeEventDeleted +
          r.trailEventDeleted +
          r.sourceFetchAuditDeleted +
          r.matchDecisionLogDeleted >
        0
      ) {
        logger.info({ orgId: org.id, ...r }, "Retention sweep deleted rows");
      }
      const finishedAt = new Date();
      await prisma.retentionSweepRun
        .create({
          data: {
            orgId: org.id,
            startedAt,
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
            repoChangeEventDeleted: r.repoChangeEventDeleted,
            trailEventDeleted: r.trailEventDeleted,
            sourceFetchAuditDeleted: r.sourceFetchAuditDeleted,
            matchDecisionLogDeleted: r.matchDecisionLogDeleted,
          },
        })
        .catch((persistErr) => {
          // Persistence failure must not impact the actual sweep result —
          // the rows are already deleted. Log and continue.
          logger.warn(
            { err: persistErr instanceof Error ? persistErr.message : String(persistErr), orgId: org.id },
            "Failed to persist RetentionSweepRun row — sweep itself succeeded",
          );
        });
    } catch (err) {
      // Per-org failure must NOT block other orgs — log and continue.
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message, orgId: org.id }, "Retention sweep failed for org");
      await prisma.retentionSweepRun
        .create({
          data: {
            orgId: org.id,
            startedAt,
            finishedAt: new Date(),
            durationMs: Date.now() - startedAt.getTime(),
            errorMessage: message.slice(0, 1000),
          },
        })
        .catch(() => {
          // Don't compound failures — the operator already saw the error
          // log line; persistence falling over here would just spam.
        });
    }
  }

  logger.info(
    { orgsSwept: orgs.length, totals, stuckSyncsReaped, stuckSyncJobsReaped },
    "Retention sweep complete",
  );
  return {
    orgsSwept: orgs.length,
    totalDeleted: totals,
    stuckSyncsReaped,
    stuckSyncJobsReaped,
  };
}
