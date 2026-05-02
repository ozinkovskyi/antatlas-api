import { resolveFreshnessConfig, type OrgSettingsLike } from "../matching/orgConfig.js";

// P2.7 — apply per-org retention TTLs.
//
// Trust note: this DELETES rows. The orgId scope on every delete is
// load-bearing: a bug that fans the call out across orgs would silently
// nuke another customer's data. Each delete:
//   - filters by orgId
//   - filters by a single date column (authoredAt / prMergedAt /
//     fetchedAt / decidedAt)
//   - uses `lt` for the cutoff (open interval — anything older)
//
// The reaper resolves a fresh OrganizationSettings row per org per run,
// so adjusting the TTL via Settings UI takes effect on the next sweep
// without restart. Returns per-table counts for observability.

export interface RetentionReapResult {
  repoChangeEventDeleted: number;
  trailEventDeleted: number;
  sourceFetchAuditDeleted: number;
  matchDecisionLogDeleted: number;
}

/** Minimal Prisma surface required by the reaper. Defined in shared so the
 *  caller (worker) can pass either a real PrismaClient or a test mock. */
export interface ReaperPrisma {
  repoChangeEvent: { deleteMany(args: { where: { orgId: string; authoredAt: { lt: Date } } }): Promise<{ count: number }> };
  trailEvent: { deleteMany(args: { where: { orgId: string; prMergedAt: { lt: Date } } }): Promise<{ count: number }> };
  sourceFetchAudit: { deleteMany(args: { where: { orgId: string; fetchedAt: { lt: Date } } }): Promise<{ count: number }> };
  matchDecisionLog: { deleteMany(args: { where: { orgId: string; decidedAt: { lt: Date } } }): Promise<{ count: number }> };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export async function reapRetention(
  prisma: ReaperPrisma,
  orgId: string,
  settings: OrgSettingsLike | null | undefined,
  now: Date = new Date(),
): Promise<RetentionReapResult> {
  const cfg = resolveFreshnessConfig(settings);
  const result: RetentionReapResult = {
    repoChangeEventDeleted: 0,
    trailEventDeleted: 0,
    sourceFetchAuditDeleted: 0,
    matchDecisionLogDeleted: 0,
  };

  const eventCutoff = new Date(now.getTime() - cfg.retainRepoChangeEventDays * MS_PER_DAY);
  result.repoChangeEventDeleted = (
    await prisma.repoChangeEvent.deleteMany({
      where: { orgId, authoredAt: { lt: eventCutoff } },
    })
  ).count;

  const trailCutoff = new Date(now.getTime() - cfg.retainTrailEventDays * MS_PER_DAY);
  result.trailEventDeleted = (
    await prisma.trailEvent.deleteMany({
      where: { orgId, prMergedAt: { lt: trailCutoff } },
    })
  ).count;

  const auditCutoff = new Date(now.getTime() - cfg.retainSourceFetchAuditDays * MS_PER_DAY);
  result.sourceFetchAuditDeleted = (
    await prisma.sourceFetchAudit.deleteMany({
      where: { orgId, fetchedAt: { lt: auditCutoff } },
    })
  ).count;

  // MatchDecisionLog default is "indefinite" (null) — only delete when
  // the org has explicitly opted in to a finite TTL. Otherwise the
  // compliance audit trail stays put.
  if (cfg.retainMatchDecisionLogDays !== null) {
    const logCutoff = new Date(now.getTime() - cfg.retainMatchDecisionLogDays * MS_PER_DAY);
    result.matchDecisionLogDeleted = (
      await prisma.matchDecisionLog.deleteMany({
        where: { orgId, decidedAt: { lt: logCutoff } },
      })
    ).count;
  }

  return result;
}
