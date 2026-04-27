// Persists the result of match_decision_engine.decide() into:
//   - DocCodeMatch (one row per (orgId, docSourceId))
//   - MatchSignal (replace-by-deleteMany on this match)
//   - MatchDecisionLog (append-only history)
//
// Single source of truth for any system-driven match write.
// Anyone who writes DocCodeMatch.status WITHOUT going through this helper is a bug.

import type { DocType, Prisma, PrismaClient } from "@prisma/client";
import type { Decision, EngineSignal } from "@antatlas/shared";
import type { SignalForPersistence } from "./collectSignals.js";

type Tx = Prisma.TransactionClient;

export interface PersistInput {
  orgId: string;
  docSourceId: string;
  signals: ReadonlyArray<SignalForPersistence>;
  decision: Decision;
  reason?: string;
}

export interface PersistResult {
  matchId: string;
  decisionLogId: string;
}

export async function persistMatchDecision(
  prisma: PrismaClient,
  input: PersistInput,
): Promise<PersistResult> {
  return prisma.$transaction((tx) => persistInTx(tx, input));
}

export async function persistInTx(tx: Tx, input: PersistInput): Promise<PersistResult> {
  const { orgId, docSourceId, signals, decision, reason } = input;

  const existing = await tx.docCodeMatch.findFirst({
    where: { orgId, docSourceId },
    select: { id: true, status: true },
  });
  const previousStatus = existing?.status ?? null;

  const docType = inferDocType(decision.status);
  const matchData = {
    orgId,
    docSourceId,
    repoId: decision.primaryRepoId ?? null,
    status: decision.status,
    score: decision.score,
    docType,
    decidedBy: "system" as const,
    decidedAt: new Date(),
  };

  const match = existing
    ? await tx.docCodeMatch.update({
        where: { id: existing.id },
        data: matchData,
      })
    : await tx.docCodeMatch.create({ data: matchData });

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
      signalsSnapshot: snapshot(signals),
      decision: actionFor(decision.status),
      decidedBy: "system",
      reason: reason ?? decision.explanation,
    },
  });

  return { matchId: match.id, decisionLogId: decisionLog.id };
}

function actionFor(status: Decision["status"]): "auto_linked" | "auto_unmapped" {
  return status === "auto_linked" ? "auto_linked" : "auto_unmapped";
}

function inferDocType(status: Decision["status"]): DocType {
  return status === "unmapped" ? "unmapped" : "service";
}

function snapshot(signals: ReadonlyArray<EngineSignal & { evidenceText?: string; evidenceLocation?: string }>) {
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
