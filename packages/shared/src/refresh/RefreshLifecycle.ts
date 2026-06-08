// RefreshLifecycle aggregate (ADR-006) — single owner of refresh chain
// state. Reads + writes the `sync_jobs` row exclusively. All API routes
// and worker handlers go through this module; no direct
// `prisma.confluenceConnection.update({data:{syncStage:...}})` writes
// remain after the ATL-053 migration cascade completes.
//
// ATL-058 — `ConfluenceConnection.sync*` columns dropped in migration
// 20260608170000. The Confluence-side reaper is gone; only
// `reapStuckSyncJobs` (which operates on `sync_jobs.status='active'`)
// remains as the real sweep. `reconcile()` below delegates to it.

import type { Prisma, PrismaClient, SyncJob } from "@prisma/client";
import { reapStuckSyncJobs } from "../sync/reapStuckSyncs.js";
import {
  AlreadyRunningError,
  IllegalTransitionError,
  OrgNotFoundError,
} from "./errors.js";

// 8 states. Six transient (idle → ingesting → linking → computing →
// terminal), three terminal (done | cancelled | dropped | failed). The
// `dropped` terminal is set by the reaper or by `runWithOrgLock`'s
// onDropped callback when the lock-busy retry budget exhausts; it is
// distinct from `failed` (which means an exception escaped the worker)
// so the UI / reporting can render different messages.
export type Stage =
  | "idle"
  | "ingesting"
  | "linking"
  | "computing"
  | "done"
  | "cancelled"
  | "dropped"
  | "failed";

const IN_FLIGHT_STAGES: ReadonlySet<Stage> = new Set([
  "ingesting",
  "linking",
  "computing",
]);

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "cancelled",
  "dropped",
  "failed",
]);

// Per-org single-flight is keyed on (orgId, scope). "org" = full chain
// (GitHub + Confluence + downstream); "github" = re-sync GitHub only;
// "confluence" = re-sync Confluence only. The partial unique index on
// sync_jobs enforces exactly one active row per (orgId, scope) at the
// DB level — concurrent start() calls race at INSERT, the loser sees
// P2002 and gets AlreadyRunningError.
export type SyncScope = "org" | "github" | "confluence";

export interface StartContext {
  orgId: string;
  scope: SyncScope;
  // Today: requestId/userId are unused inside the aggregate but logged
  // by callers via the structured logger threaded through deps. Captured
  // here so the contract stays symmetric — future telemetry / audit work
  // doesn't need to widen the signature.
  requestId?: string;
  userId?: string | null;
}

export interface StartResult {
  syncJobId: string;
  stage: Stage;
}

export type CancelOutcome =
  | { kind: "cancel_requested"; requestedAt: Date; syncJobId: string }
  | { kind: "already_requested"; requestedAt: Date; syncJobId: string }
  // The zombie path: row says active but no worker is actually running.
  // Synchronously close it out and return so the UI can clear its
  // optimistic state without waiting for the reaper to sweep on the
  // next 60s tick.
  | { kind: "reconciled"; priorStage: Stage; syncJobId: string }
  | { kind: "noop_no_chain" };

export interface ChainStatus {
  stage: Stage;
  progress: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelRequestedAt: Date | null;
  error: string | null;
  syncJobId: string | null;
}

export interface ReconcileOptions {
  stuckAfterMs?: number;
}

/** Structured event handed to deps.onTerminalRace when a parallel hop
 *  tries to advance a row that another hop already finished. Wire to
 *  pino + telemetry; never silent. See advance() docstring. */
export type TerminalRaceEvent = {
  kind: "advance_on_terminal";
  syncJobId: string;
  currentStatus: string;
  attemptedStage: Stage;
};

export interface RefreshLifecycleDeps {
  prisma: PrismaClient;
  /** Called when advance() detects a parallel-chain race. The aggregate
   *  itself doesn't log — the consumer wires its structured logger.
   *  Omitting this makes terminal races silent again; do not. */
  onTerminalRace?: (event: TerminalRaceEvent) => void;
}

// Threshold at which a row claiming `status='active'` is considered
// stale enough to take over on the next start() call. Mirrors the value
// used by the periodic reaper in reapStuckSyncs.ts — same number on
// purpose so the two paths agree about what "stuck" means.
const STUCK_SYNC_AFTER_MS = 5 * 60 * 1000;

const PRISMA_UNIQUE_VIOLATION = "P2002";

function isPrismaUniqueViolation(err: unknown): err is Prisma.PrismaClientKnownRequestError {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === PRISMA_UNIQUE_VIOLATION
  );
}

function rowToChainStatus(row: SyncJobRow | null): ChainStatus {
  if (row == null) {
    return {
      stage: "idle",
      progress: 0,
      startedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      error: null,
      syncJobId: null,
    };
  }
  return {
    stage: resolveStageFromRow(row),
    progress: row.progress,
    startedAt: row.startedAt,
    finishedAt: row.completedAt,
    cancelRequestedAt: row.cancelRequestedAt ?? null,
    error: row.error,
    syncJobId: row.id,
  };
}

// SyncJob.status is "active" | "done" | "failed" today; `stage` is a
// new column (ATL-055) that workers update as they progress through
// ingesting → linking → computing. For a finished row, the terminal
// status IS the stage — workers don't write "done" to stage, they write
// it to status, and getStatus() projects.
function resolveStageFromRow(row: SyncJobRow): Stage {
  if (row.status === "active") {
    const stageCandidate = (row.stage ?? "ingesting") as Stage;
    return IN_FLIGHT_STAGES.has(stageCandidate) ? stageCandidate : "ingesting";
  }
  if (row.status === "done") return "done";
  if (row.status === "cancelled") return "cancelled";
  if (row.status === "dropped") return "dropped";
  if (row.status === "failed") return "failed";
  // Defensive fallback — unknown status means we can't render anything
  // useful; default to idle so the UI clears rather than guesses.
  return "idle";
}

// The Prisma client (regenerated after the ATL-055 schema change) already
// declares `stage` and `cancelRequestedAt`. We re-export SyncJob as the
// row shape; the local alias kept around to ease future schema evolution.
type SyncJobRow = SyncJob;

const SYNC_JOB_SELECT = {
  id: true,
  orgId: true,
  scope: true,
  repoId: true,
  status: true,
  progress: true,
  error: true,
  startedAt: true,
  completedAt: true,
  stage: true,
  cancelRequestedAt: true,
} as const;

export class RefreshLifecycle {
  constructor(private readonly deps: RefreshLifecycleDeps) {}

  /**
   * Claim a fresh refresh slot for the org. Returns the new `sync_jobs`
   * row's id + initial stage. The partial unique index on
   * `(org_id, scope) WHERE status='active'` makes concurrent claims
   * race at INSERT; the loser catches P2002 and throws
   * AlreadyRunningError carrying the winner's id.
   *
   * Takeover semantics: if an active row exists but its startedAt is
   * older than STUCK_SYNC_AFTER_MS, it's marked failed (reaped) before
   * the new claim so a real worker crash doesn't permanently block
   * future refreshes. Matches the runReaperLoop watchdog's behavior.
   */
  async start(ctx: StartContext): Promise<StartResult> {
    const org = await this.deps.prisma.organization.findUnique({
      where: { id: ctx.orgId },
      select: { id: true },
    });
    if (!org) throw new OrgNotFoundError(ctx.orgId);

    return await this.deps.prisma.$transaction(async (tx) => {
      const stuckBefore = new Date(Date.now() - STUCK_SYNC_AFTER_MS);
      await tx.syncJob.updateMany({
        where: {
          orgId: ctx.orgId,
          scope: ctx.scope,
          status: "active",
          startedAt: { lt: stuckBefore },
        },
        data: {
          status: "failed",
          completedAt: new Date(),
          error: "stale claim taken over on new start()",
        },
      });
      try {
        const row = await tx.syncJob.create({
          data: {
            orgId: ctx.orgId,
            scope: ctx.scope,
            status: "active",
            progress: 0,
            stage: "ingesting",
          } as Prisma.SyncJobUncheckedCreateInput,
          select: SYNC_JOB_SELECT,
        });
        return { syncJobId: row.id, stage: "ingesting" as Stage };
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const existing = await tx.syncJob.findFirst({
            where: { orgId: ctx.orgId, scope: ctx.scope, status: "active" },
            select: { id: true },
          });
          throw new AlreadyRunningError(existing?.id ?? "<unknown>");
        }
        throw err;
      }
    });
  }

  /**
   * Cancel an active chain. Returns a tagged outcome — `cancel_requested`
   * on the happy path, `already_requested` for idempotent re-calls,
   * `reconciled` for the zombie case (row says active but no actual
   * work exists), `noop_no_chain` when the org has no active row.
   *
   * The zombie path is the structural fix that today's watchdog patch
   * implemented inline at the route layer — moving it here means every
   * caller benefits, not just /freshness/refresh/cancel.
   */
  async cancel(orgId: string): Promise<CancelOutcome> {
    const active = await this.deps.prisma.syncJob.findFirst({
      where: { orgId, status: "active" },
      orderBy: { startedAt: "desc" },
      select: SYNC_JOB_SELECT,
    });
    if (active == null) {
      return { kind: "noop_no_chain" };
    }
    if (active.cancelRequestedAt != null) {
      return {
        kind: "already_requested",
        requestedAt: active.cancelRequestedAt,
        syncJobId: active.id,
      };
    }
    // Zombie reconciliation. If the row has been active longer than the
    // stale threshold, no live worker is reading the cancel signal —
    // setting it would pin the UI in "Cancelling…" indefinitely.
    // Close the row synchronously instead.
    const ageMs = Date.now() - active.startedAt.getTime();
    if (ageMs > STUCK_SYNC_AFTER_MS) {
      await this.deps.prisma.syncJob.update({
        where: { id: active.id },
        data: {
          status: "failed",
          completedAt: new Date(),
          error: "reconciled on cancel — no live chain",
        },
      });
      return {
        kind: "reconciled",
        priorStage: resolveStageFromRow(active),
        syncJobId: active.id,
      };
    }
    const requestedAt = new Date();
    await this.deps.prisma.syncJob.update({
      where: { id: active.id },
      data: { cancelRequestedAt: requestedAt },
    });
    return { kind: "cancel_requested", requestedAt, syncJobId: active.id };
  }

  /** Worker-side stage progression mid-chain.
   *
   *  Parallel-chain race semantics (2026-06-08 hardening): a single
   *  `sync_jobs` row backs both the Confluence-side and GitHub-side
   *  worker chains. When one side short-circuits and the other is still
   *  mid-flight, this method WOULD have thrown `IllegalTransitionError`
   *  on the late side — which `wrapWithLifecycle` caught, BullMQ marked
   *  failed, and the UI never saw. The chain died silently. The exact
   *  bug that hid the cc_app commit on 2026-06-08.
   *
   *  Now: terminal-on-advance is treated as a coordination race, not a
   *  programming error. The current row state wins; the late advance
   *  is a no-op. The caller's enqueue of the next hop still runs — so
   *  the chain continues mechanically even when state coordination
   *  loses. `onTerminalRace` deps callback receives a structured event
   *  so the API can log + ship to telemetry; without it the bug is
   *  silent again. Wire one when you instantiate the aggregate.
   *
   *  An `IllegalTransitionError` is still thrown when the CALLER
   *  passes an illegal target stage (e.g. "done" via advance instead
   *  of finish) — that's a real programming error, not a race. */
  async advance(syncJobId: string, stage: Stage, progress?: number): Promise<void> {
    if (!IN_FLIGHT_STAGES.has(stage)) {
      throw new IllegalTransitionError(syncJobId, "<advance>", stage);
    }
    const row = await this.deps.prisma.syncJob.findUnique({
      where: { id: syncJobId },
      select: { status: true, stage: true },
    });
    if (row == null) return;
    if (TERMINAL_STATUSES.has(row.status)) {
      this.deps.onTerminalRace?.({
        kind: "advance_on_terminal",
        syncJobId,
        currentStatus: row.status,
        attemptedStage: stage,
      });
      return;
    }
    await this.deps.prisma.syncJob.update({
      where: { id: syncJobId },
      data: {
        stage,
        ...(progress != null ? { progress } : {}),
      } as Prisma.SyncJobUncheckedUpdateInput,
    });
  }

  /** Worker-side terminal closure. Idempotent: closing an already-
   *  terminal row is a no-op (allows safe try/finally wrapping). */
  async finish(
    syncJobId: string,
    terminal: "done" | "cancelled" | "dropped" | "failed",
    error?: string,
  ): Promise<void> {
    const row = await this.deps.prisma.syncJob.findUnique({
      where: { id: syncJobId },
      select: { status: true },
    });
    if (row == null) return;
    if (TERMINAL_STATUSES.has(row.status)) return;
    await this.deps.prisma.syncJob.update({
      where: { id: syncJobId },
      data: {
        status: terminal,
        completedAt: new Date(),
        progress: terminal === "done" ? 100 : undefined,
        error: error ?? null,
      },
    });
  }

  /** Periodic reaper integration. Sweeps `sync_jobs.status='active'`
   *  rows whose worker died mid-flight. ATL-058 collapsed the Confluence-
   *  side sweep here too (the `ConfluenceConnection.sync*` columns it
   *  targeted were dropped), so the aggregate now owns the single
   *  remaining sweep policy and the `runReaperLoop` watchdog routes
   *  through this one entry point. */
  async reconcile(opts: ReconcileOptions = {}): Promise<{ reaped: number }> {
    const sj = await reapStuckSyncJobs(this.deps.prisma, { stuckAfterMs: opts.stuckAfterMs });
    return { reaped: sj.reaped };
  }

  /** Read the canonical chain state for an org. Returns "idle" + null
   *  fields when no row exists. Used by /confluence/status and
   *  /github/last-sync after ATL-056. */
  async getStatus(orgId: string): Promise<ChainStatus> {
    const row = (await this.deps.prisma.syncJob.findFirst({
      where: { orgId },
      orderBy: { startedAt: "desc" },
      select: SYNC_JOB_SELECT,
    })) as SyncJobRow | null;
    return rowToChainStatus(row);
  }
}
