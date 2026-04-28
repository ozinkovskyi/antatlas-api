// Persists the result of decide() into:
//   - DocCodeMatch (one row per (orgId, docSourceId))
//   - MatchSignal (replace-by-deleteMany on this match)
//   - MatchDecisionLog (append-only history)
//
// Single source of truth for any system-driven match write.
// Anyone who writes DocCodeMatch.status WITHOUT going through this helper is a bug.

import type { DocType, Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { Decision, EngineSignal } from "./match_decision_engine.js";

type Tx = Prisma.TransactionClient;

export interface SignalForPersistence extends EngineSignal {
  evidenceText?: string;
  evidenceLocation?: string;
}

export interface PersistInput {
  orgId: string;
  docSourceId: string;
  signals: ReadonlyArray<SignalForPersistence>;
  decision: Decision;
  reason?: string;
}

export interface PersistResult {
  matchId: string;
  decisionLogId: string | null;
  skipped: boolean;
}

// Statuses set by a human reviewer. The system path (this module) must never
// silently overwrite them — see the demotion-semantics test. Humans transition
// out of these via routes/matches.ts (matchReview helpers).
const HUMAN_LOCKED_STATUSES = ["confirmed", "rejected", "deferred"] as const;

// Zod schema for the JSONB snapshot we write to MatchDecisionLog.signalsSnapshot.
// Keeping this enforced at the persistence boundary (instead of trusting Prisma's
// `Json` type) prevents corrupt rows from accumulating in the audit trail.
const SignalSnapshotItemSchema = z.object({
  type: z.string(),
  source: z.string().nullable(),
  value: z.string().nullable(),
  weight: z.number(),
  repoId: z.string().nullable(),
  specId: z.string().nullable(),
  evidenceText: z.string().nullable(),
  evidenceLocation: z.string().nullable(),
});
export const SignalsSnapshotSchema = z.array(SignalSnapshotItemSchema);
export type SignalsSnapshot = z.infer<typeof SignalsSnapshotSchema>;

export async function persistMatchDecision(
  prisma: PrismaClient,
  input: PersistInput,
): Promise<PersistResult> {
  return prisma.$transaction((tx) => persistInTx(tx, input));
}

export async function persistInTx(tx: Tx, input: PersistInput): Promise<PersistResult> {
  const { orgId, docSourceId, signals, decision, reason } = input;

  const existing = await tx.docCodeMatch.findUnique({
    where: { orgId_docSourceId: { orgId, docSourceId } },
    select: { id: true, status: true },
  });
  const previousStatus = existing?.status ?? null;

  // Demotion guard: a human-set status (confirmed/rejected/deferred) is sticky.
  // The system re-decide path (this function) must not silently flip it. The
  // human can still transition out via the review API. We do not even append a
  // MatchDecisionLog row here — the original human decision is the audit
  // record, and noisy "system would have done X" entries on every re-run would
  // bury the meaningful events.
  if (existing && (HUMAN_LOCKED_STATUSES as readonly string[]).includes(existing.status)) {
    return { matchId: existing.id, decisionLogId: null, skipped: true };
  }

  const docType = inferDocType(decision.status);
  const matchData = {
    orgId,
    docSourceId,
    repoId: decision.primaryRepoId ?? null,
    specId: decision.primarySpecId ?? null,
    status: decision.status,
    score: decision.score,
    docType,
    decidedBy: "system" as const,
    decidedAt: new Date(),
  };

  // Upsert on the (orgId, docSourceId) compound unique. The constraint protects
  // against duplicate rows even if two jobs race past the findUnique above.
  const match = await tx.docCodeMatch.upsert({
    where: { orgId_docSourceId: { orgId, docSourceId } },
    update: matchData,
    create: matchData,
  });

  await tx.matchSignal.deleteMany({ where: { matchId: match.id } });
  if (signals.length > 0) {
    await tx.matchSignal.createMany({
      data: signals.map((s) => ({
        orgId,
        matchId: match.id,
        type: s.type,
        source: s.source ?? "regex",
        value: s.value ?? "",
        weight: s.weight,
        evidenceText: s.evidenceText ?? null,
        evidenceLocation: s.evidenceLocation ?? null,
      })),
    });
  }

  const snapshotData = SignalsSnapshotSchema.parse(snapshot(signals));

  const decisionLog = await tx.matchDecisionLog.create({
    data: {
      orgId,
      matchId: match.id,
      docSourceId,
      repoId: decision.primaryRepoId ?? null,
      specId: decision.primarySpecId ?? null,
      previousStatus,
      newStatus: decision.status,
      score: decision.score,
      signalsSnapshot: snapshotData,
      decision: actionFor(decision.status),
      decidedBy: "system",
      reason: reason ?? decision.explanation,
    },
  });

  return { matchId: match.id, decisionLogId: decisionLog.id, skipped: false };
}

function actionFor(status: Decision["status"]): "auto_linked" | "auto_unmapped" {
  return status === "auto_linked" ? "auto_linked" : "auto_unmapped";
}

function inferDocType(status: Decision["status"]): DocType {
  return status === "unmapped" ? "unmapped" : "service";
}

function snapshot(
  signals: ReadonlyArray<EngineSignal & { evidenceText?: string; evidenceLocation?: string }>,
) {
  return signals.map((s) => ({
    type: s.type,
    source: s.source ?? null,
    value: s.value ?? null,
    weight: s.weight,
    repoId: s.repoId ?? null,
    specId: s.specId ?? null,
    evidenceText: s.evidenceText ?? null,
    evidenceLocation: s.evidenceLocation ?? null,
  }));
}
