import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { reapRetention } from "@antatlas/shared";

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
}> {
  const orgs = await prisma.organization.findMany({ select: { id: true } });
  const totals = { repoChangeEvent: 0, trailEvent: 0, sourceFetchAudit: 0, matchDecisionLog: 0 };

  for (const org of orgs) {
    const settings = await prisma.organizationSettings.findUnique({ where: { orgId: org.id } });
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
    } catch (err) {
      // Per-org failure must NOT block other orgs — log and continue.
      logger.error(
        { err: err instanceof Error ? err.message : String(err), orgId: org.id },
        "Retention sweep failed for org",
      );
    }
  }

  logger.info({ orgsSwept: orgs.length, totals }, "Retention sweep complete");
  return { orgsSwept: orgs.length, totalDeleted: totals };
}
