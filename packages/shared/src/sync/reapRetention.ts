import { resolveFreshnessConfig, type OrgSettingsLike } from "../matching/orgConfig.js";

// P2.7 — apply per-org retention TTLs. P3.C.3 — dry-run mode.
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
//
// Dry-run mode (P3.C.3): when `options.dryRun=true`, every deleteMany is
// replaced by count() with the same WHERE clause — the result shape is
// the rows that WOULD have been deleted. Used for the production rollout
// window so operators can verify TTL configuration before destructive
// writes go live.

export interface RetentionReapResult {
  repoChangeEventDeleted: number;
  trailEventDeleted: number;
  sourceFetchAuditDeleted: number;
  matchDecisionLogDeleted: number;
  // B7 — OrgAuditEvent reaping. Distinct from sourceFetchAuditDeleted
  // (that's the source-content-fetch trail). orgAuditEvent rows record
  // mutation events (settings PUTs, syncs, proposal approvals, etc.).
  orgAuditEventDeleted: number;
}

export interface RetentionReapOptions {
  dryRun?: boolean;
}

type DateColWhere<T extends string> = { where: { orgId: string } & { [K in T]: { lt: Date } } };

/** Minimal Prisma surface required by the reaper. Defined in shared so the
 *  caller (worker) can pass either a real PrismaClient or a test mock.
 *  Includes both deleteMany and count so dry-run can swap on demand. */
export interface ReaperPrisma {
  repoChangeEvent: {
    deleteMany(args: DateColWhere<"authoredAt">): Promise<{ count: number }>;
    count(args: DateColWhere<"authoredAt">): Promise<number>;
  };
  trailEvent: {
    deleteMany(args: DateColWhere<"prMergedAt">): Promise<{ count: number }>;
    count(args: DateColWhere<"prMergedAt">): Promise<number>;
  };
  sourceFetchAudit: {
    deleteMany(args: DateColWhere<"fetchedAt">): Promise<{ count: number }>;
    count(args: DateColWhere<"fetchedAt">): Promise<number>;
  };
  matchDecisionLog: {
    deleteMany(args: DateColWhere<"decidedAt">): Promise<{ count: number }>;
    count(args: DateColWhere<"decidedAt">): Promise<number>;
  };
  orgAuditEvent: {
    deleteMany(args: DateColWhere<"createdAt">): Promise<{ count: number }>;
    count(args: DateColWhere<"createdAt">): Promise<number>;
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

async function reapTable<T extends string>(
  table: {
    deleteMany(args: DateColWhere<T>): Promise<{ count: number }>;
    count(args: DateColWhere<T>): Promise<number>;
  },
  args: DateColWhere<T>,
  dryRun: boolean,
): Promise<number> {
  if (dryRun) return table.count(args);
  return (await table.deleteMany(args)).count;
}

export async function reapRetention(
  prisma: ReaperPrisma,
  orgId: string,
  settings: OrgSettingsLike | null | undefined,
  now: Date = new Date(),
  options: RetentionReapOptions = {},
): Promise<RetentionReapResult> {
  const cfg = resolveFreshnessConfig(settings);
  const dryRun = options.dryRun === true;
  const result: RetentionReapResult = {
    repoChangeEventDeleted: 0,
    trailEventDeleted: 0,
    sourceFetchAuditDeleted: 0,
    matchDecisionLogDeleted: 0,
    orgAuditEventDeleted: 0,
  };

  const eventCutoff = new Date(now.getTime() - cfg.retainRepoChangeEventDays * MS_PER_DAY);
  result.repoChangeEventDeleted = await reapTable(
    prisma.repoChangeEvent,
    { where: { orgId, authoredAt: { lt: eventCutoff } } },
    dryRun,
  );

  const trailCutoff = new Date(now.getTime() - cfg.retainTrailEventDays * MS_PER_DAY);
  result.trailEventDeleted = await reapTable(
    prisma.trailEvent,
    { where: { orgId, prMergedAt: { lt: trailCutoff } } },
    dryRun,
  );

  const auditCutoff = new Date(now.getTime() - cfg.retainSourceFetchAuditDays * MS_PER_DAY);
  result.sourceFetchAuditDeleted = await reapTable(
    prisma.sourceFetchAudit,
    { where: { orgId, fetchedAt: { lt: auditCutoff } } },
    dryRun,
  );

  // MatchDecisionLog default is "indefinite" (null) — only delete when
  // the org has explicitly opted in to a finite TTL. Otherwise the
  // compliance audit trail stays put.
  if (cfg.retainMatchDecisionLogDays !== null) {
    const logCutoff = new Date(now.getTime() - cfg.retainMatchDecisionLogDays * MS_PER_DAY);
    result.matchDecisionLogDeleted = await reapTable(
      prisma.matchDecisionLog,
      { where: { orgId, decidedAt: { lt: logCutoff } } },
      dryRun,
    );
  }

  // B7 — OrgAuditEvent retention. Distinct default (365d) from the
  // freshness defaults; lives in OrgSettings as `retainOrgAuditEventDays`.
  // `0` is the "keep forever" sentinel, mirroring matchDecisionLog.
  const orgAuditTTL =
    cfg.retainOrgAuditEventDays !== null ? cfg.retainOrgAuditEventDays : 365;
  if (orgAuditTTL > 0) {
    const orgAuditCutoff = new Date(now.getTime() - orgAuditTTL * MS_PER_DAY);
    result.orgAuditEventDeleted = await reapTable(
      prisma.orgAuditEvent,
      { where: { orgId, createdAt: { lt: orgAuditCutoff } } },
      dryRun,
    );
  }

  return result;
}
