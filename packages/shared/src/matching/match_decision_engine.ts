// Centralized decision engine for doc ↔ code matches.
// This file is the ONLY place allowed to derive `MatchStatus` from signals.
// Any code that maps signals/scores → status outside this module is a bug.

import type { SignalType } from "@prisma/client";
import { isWeakEvidence } from "../utils/matchSignals.js";

export type EngineStatus = "auto_linked" | "needs_review" | "unmapped";

export interface EngineSignal {
  type: SignalType;
  source?: string;
  weight: number;
  value?: string;
  repoId?: string | null;
  specId?: string | null;
}

export interface Decision {
  score: number;
  status: EngineStatus;
  explanation: string;
  primaryRepoId?: string;
  primarySpecId?: string;
}

const AUTO_LINKED_THRESHOLD = 70;
const NEEDS_REVIEW_THRESHOLD = 40;
const CONFLICT_GAP = 15;
const LLM_FACTOR = 0.5;

const TYPE_FACTOR: Record<SignalType, number> = {
  repo_name: 1.0,
  repo_url: 1.0,
  service_name: 1.0,
  spec_endpoint: 1.0,
  spec_schema: 1.0,
  operation_id: 1.0,
  codeowners: 1.0,
  file_path: 1.0,
  package_name: 1.0,
  doc_link: 1.0,
  manual_override: 1.0,
  system_generated: 1.0,
  llm_semantic_support: LLM_FACTOR,
};

interface TargetScore {
  targetId: string;
  score: number;
  signalCount: number;
  hasDeterministic: boolean;
}

export function decide(signals: ReadonlyArray<EngineSignal>): Decision {
  if (signals.length === 0) {
    return { score: 0, status: "unmapped", explanation: "no signals" };
  }

  const repoScores = aggregateByTarget(signals, (s) => s.repoId ?? null);
  const specScores = aggregateByTarget(signals, (s) => s.specId ?? null);

  const primaryRepo = repoScores[0];
  const primarySpec = specScores[0];

  const primaryScore = Math.max(primaryRepo?.score ?? 0, primarySpec?.score ?? 0);
  const primaryFromRepo = (primaryRepo?.score ?? 0) >= (primarySpec?.score ?? 0);
  const allLLM = signals.every((s) => isWeakEvidence(s.type));

  const repoConflict = isConflict(repoScores);
  const specConflict = isConflict(specScores);

  // Conflict only matters for the side that contributed the primary score.
  // A strong primary spec must not be downgraded to needs_review just because
  // two unrelated repos happen to score close to each other (and vice versa).
  const primaryConflict = primaryFromRepo ? repoConflict : specConflict;

  const status = computeStatus({
    primaryScore,
    allLLM,
    conflict: primaryConflict,
  });

  const explanation = buildExplanation({
    status,
    primaryScore,
    allLLM,
    primaryRepo,
    primarySpec,
    repoConflict,
    specConflict,
    signalCount: signals.length,
  });

  return {
    score: Math.round(primaryScore),
    status,
    explanation,
    ...(primaryRepo ? { primaryRepoId: primaryRepo.targetId } : {}),
    ...(primarySpec ? { primarySpecId: primarySpec.targetId } : {}),
  };
}

function aggregateByTarget(
  signals: ReadonlyArray<EngineSignal>,
  pick: (s: EngineSignal) => string | null,
): TargetScore[] {
  const buckets = new Map<string, EngineSignal[]>();
  for (const s of signals) {
    const target = pick(s);
    if (!target) continue;
    const arr = buckets.get(target) ?? [];
    arr.push(s);
    buckets.set(target, arr);
  }

  return Array.from(buckets.entries())
    .map(([targetId, sigs]) => ({
      targetId,
      score: scoreFor(sigs),
      signalCount: sigs.length,
      hasDeterministic: sigs.some((s) => !isWeakEvidence(s.type)),
    }))
    .sort((a, b) => b.score - a.score);
}

function scoreFor(signals: ReadonlyArray<EngineSignal>): number {
  const raw = signals.reduce((acc, s) => {
    const factor = TYPE_FACTOR[s.type] ?? 1.0;
    return acc + s.weight * 100 * factor;
  }, 0);
  return Math.max(0, Math.min(100, raw));
}

function isConflict(scores: ReadonlyArray<TargetScore>): boolean {
  if (scores.length < 2) return false;
  const top = scores[0]!.score;
  const runnerUp = scores[1]!.score;
  return top - runnerUp < CONFLICT_GAP && top >= NEEDS_REVIEW_THRESHOLD;
}

function computeStatus(args: {
  primaryScore: number;
  allLLM: boolean;
  conflict: boolean;
}): EngineStatus {
  const { primaryScore, allLLM, conflict } = args;

  if (allLLM) {
    return primaryScore >= NEEDS_REVIEW_THRESHOLD ? "needs_review" : "unmapped";
  }
  if (primaryScore < NEEDS_REVIEW_THRESHOLD) return "unmapped";
  if (primaryScore < AUTO_LINKED_THRESHOLD) return "needs_review";
  if (conflict) return "needs_review";
  return "auto_linked";
}

function buildExplanation(args: {
  status: EngineStatus;
  primaryScore: number;
  allLLM: boolean;
  primaryRepo?: TargetScore;
  primarySpec?: TargetScore;
  repoConflict: boolean;
  specConflict: boolean;
  signalCount: number;
}): string {
  const { status, primaryScore, allLLM, primaryRepo, primarySpec, repoConflict, specConflict, signalCount } = args;
  const parts: string[] = [];
  parts.push(`status=${status}`);
  parts.push(`score=${Math.round(primaryScore)}`);
  parts.push(`signals=${signalCount}`);

  if (allLLM) parts.push("llm-only (guardrail: cannot auto-link)");
  if (repoConflict) parts.push(`repo-conflict (top=${Math.round(primaryRepo!.score)})`);
  if (specConflict) parts.push(`spec-conflict (top=${Math.round(primarySpec!.score)})`);
  if (primaryRepo) parts.push(`primaryRepo=${primaryRepo.targetId}`);
  if (primarySpec) parts.push(`primarySpec=${primarySpec.targetId}`);

  return parts.join(" | ");
}
