import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  reapRetention,
  reapStuckSyncJobs,
} from "@antatlas/shared";
import { config } from "../config.js";
import { sendRetentionSweepSummary } from "../integrations/slack.client.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("reapRetention");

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
  totalDeleted: {
    repoChangeEvent: number;
    trailEvent: number;
    sourceFetchAudit: number;
    matchDecisionLog: number;
    // B7 — distinct from sourceFetchAudit; this is the mutation-event log
    // (settings PUTs, sync triggers, proposal lifecycle).
    orgAuditEvent: number;
  };
  // ATL-058 — `stuckSyncsReaped` (Confluence-side count) is preserved in
  // the return shape as a constant 0 so callers don't have to change
  // their destructuring; the Confluence-side reaper itself was retired
  // when the underlying `ConfluenceConnection.sync*` columns were
  // dropped in migration 20260608170000.
  stuckSyncsReaped: number;
  stuckSyncJobsReaped: number;
}> {
  const logger = sharedLogger("reapRetention", _job);
  // P3.B.4 — defense in depth: even if the worker hasn't restarted in 24h,
  // the nightly retention sweep also runs the stuck-sync reaper. Boot-time
  // is the primary path; this is the fallback for long-running deploys.
  // ATL-058 — only the SyncJob-side reap remains; the Confluence-side
  // reap is gone (columns dropped).
  let stuckSyncJobsReaped = 0;
  try {
    stuckSyncJobsReaped = (await reapStuckSyncJobs(prisma)).reaped;
    if (stuckSyncJobsReaped > 0) {
      logger.warn(
        { stuckSyncJobsReaped },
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
  const totals = {
    repoChangeEvent: 0,
    trailEvent: 0,
    sourceFetchAudit: 0,
    matchDecisionLog: 0,
    orgAuditEvent: 0,
  };
  const dryRun = config.RETENTION_DRY_RUN;
  if (dryRun) {
    logger.warn(
      "Retention reaper DRY-RUN active — count() instead of deleteMany; no rows will be deleted",
    );
  }

  for (const org of orgs) {
    const settings = await prisma.organizationSettings.findUnique({ where: { orgId: org.id } });
    // P3.B.7 — capture timing + outcome around each per-org reap so we
    // can persist a RetentionSweepRun row regardless of success/failure.
    // The Settings → Data retention panel reads the most recent row.
    const startedAt = new Date();
    try {
      const r = await reapRetention(prisma, org.id, settings, undefined, { dryRun });
      totals.repoChangeEvent += r.repoChangeEventDeleted;
      totals.trailEvent += r.trailEventDeleted;
      totals.sourceFetchAudit += r.sourceFetchAuditDeleted;
      totals.matchDecisionLog += r.matchDecisionLogDeleted;
      totals.orgAuditEvent += r.orgAuditEventDeleted;
      if (
        r.repoChangeEventDeleted +
          r.trailEventDeleted +
          r.sourceFetchAuditDeleted +
          r.matchDecisionLogDeleted +
          r.orgAuditEventDeleted >
        0
      ) {
        logger.info(
          { orgId: org.id, dryRun, ...r },
          dryRun ? "Retention dry-run found candidate rows" : "Retention sweep deleted rows",
        );
      }
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      // Skip RetentionSweepRun persistence in dry-run mode — those rows
      // would be indistinguishable from real sweeps in the audit panel
      // without a schema change. Slack + worker logs are the dry-run
      // record; real sweeps still persist to the DB as before.
      if (!dryRun) {
        await prisma.retentionSweepRun
          .create({
            data: {
              orgId: org.id,
              startedAt,
              finishedAt,
              durationMs,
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
      }
      // P3.C.3 — post a per-org summary to the ops Slack webhook when
      // configured. Wrapped in try/catch so a Slack outage can't block
      // the sweep loop. Only fires when at least one count is non-zero
      // OR we're in dry-run mode (empty real sweeps are routine and
      // would spam the channel).
      if (
        config.OPS_SLACK_WEBHOOK_URL &&
        (dryRun ||
          r.repoChangeEventDeleted +
            r.trailEventDeleted +
            r.sourceFetchAuditDeleted +
            r.matchDecisionLogDeleted +
            r.orgAuditEventDeleted >
            0)
      ) {
        try {
          await sendRetentionSweepSummary(config.OPS_SLACK_WEBHOOK_URL, {
            orgId: org.id,
            dryRun,
            durationMs,
            counts: {
              repoChangeEvent: r.repoChangeEventDeleted,
              trailEvent: r.trailEventDeleted,
              sourceFetchAudit: r.sourceFetchAuditDeleted,
              matchDecisionLog: r.matchDecisionLogDeleted,
            },
          });
        } catch (slackErr) {
          logger.warn(
            { err: slackErr instanceof Error ? slackErr.message : String(slackErr), orgId: org.id },
            "Failed to post retention sweep summary to ops Slack — sweep itself succeeded",
          );
        }
      }
    } catch (err) {
      // Per-org failure must NOT block other orgs — log and continue.
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message, orgId: org.id, dryRun }, "Retention sweep failed for org");
      // Mirror the success path: dry-run leaves no persistence trail.
      if (!dryRun) {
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
  }

  logger.info(
    { orgsSwept: orgs.length, totals, stuckSyncJobsReaped, dryRun },
    dryRun ? "Retention dry-run complete" : "Retention sweep complete",
  );
  return {
    orgsSwept: orgs.length,
    totalDeleted: totals,
    // ATL-058 — Confluence-side reaper retired; constant 0 preserves
    // the return-shape contract for any in-flight callers/tests.
    stuckSyncsReaped: 0,
    stuckSyncJobsReaped,
  };
}
