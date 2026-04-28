import { describe, expect, it } from "vitest";
import { decide, type EngineSignal } from "../matching/match_decision_engine.js";

const REPO_A = "repo-a";
const REPO_B = "repo-b";
const SPEC_A = "spec-a";

function s(over: Partial<EngineSignal> & { type: EngineSignal["type"]; weight: number }): EngineSignal {
  return { repoId: REPO_A, source: "regex", value: "v", ...over };
}

describe("match_decision_engine — empty input", () => {
  it("returns unmapped for an empty signals array", () => {
    const d = decide([]);
    expect(d.status).toBe("unmapped");
    expect(d.score).toBe(0);
    expect(d.primaryRepoId).toBeUndefined();
    expect(d.primarySpecId).toBeUndefined();
    expect(d.explanation).toContain("no signals");
  });
});

describe("match_decision_engine — thresholds (70 / 40 / <40)", () => {
  it("score >= 70 → auto_linked", () => {
    const d = decide([s({ type: "repo_url", weight: 0.7 })]);
    expect(d.score).toBe(70);
    expect(d.status).toBe("auto_linked");
  });

  it("score >= 40 and < 70 → needs_review", () => {
    const d = decide([s({ type: "file_path", weight: 0.5 })]);
    expect(d.score).toBe(50);
    expect(d.status).toBe("needs_review");
  });

  it("score < 40 → unmapped", () => {
    const d = decide([s({ type: "file_path", weight: 0.3 })]);
    expect(d.score).toBe(30);
    expect(d.status).toBe("unmapped");
  });

  it("threshold boundary: exactly 70 → auto_linked", () => {
    const d = decide([s({ type: "repo_url", weight: 0.7 })]);
    expect(d.score).toBe(70);
    expect(d.status).toBe("auto_linked");
  });

  it("threshold boundary: exactly 40 → needs_review", () => {
    const d = decide([s({ type: "file_path", weight: 0.4 })]);
    expect(d.score).toBe(40);
    expect(d.status).toBe("needs_review");
  });

  it("threshold boundary: 39 → unmapped", () => {
    const d = decide([s({ type: "file_path", weight: 0.39 })]);
    expect(d.score).toBe(39);
    expect(d.status).toBe("unmapped");
  });

  it("score caps at 100 even when raw sum would exceed", () => {
    const d = decide([
      s({ type: "repo_url", weight: 1.0 }),
      s({ type: "file_path", weight: 1.0 }),
      s({ type: "codeowners", weight: 1.0 }),
    ]);
    expect(d.score).toBe(100);
    expect(d.status).toBe("auto_linked");
  });
});

describe("match_decision_engine — deterministic strong match", () => {
  it("multiple deterministic signals targeting one repo → auto_linked with primaryRepoId set", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.6, repoId: REPO_A }),
      s({ type: "file_path", weight: 0.3, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(90);
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe(REPO_A);
    expect(d.explanation).toContain("auto_linked");
    expect(d.explanation).toContain(REPO_A);
  });

  it("manual_override with weight 1.0 alone → auto_linked", () => {
    const d = decide([s({ type: "manual_override", weight: 1.0, source: "user" })]);
    expect(d.score).toBe(100);
    expect(d.status).toBe("auto_linked");
  });
});

describe("match_decision_engine — medium-confidence", () => {
  it("a few weak deterministic signals summing to ~50 → needs_review", () => {
    const d = decide([
      s({ type: "service_name", weight: 0.3 }),
      s({ type: "doc_link", weight: 0.2 }),
    ]);
    expect(d.score).toBe(50);
    expect(d.status).toBe("needs_review");
  });
});

describe("match_decision_engine — unmapped", () => {
  it("very low cumulative weight → unmapped", () => {
    const d = decide([s({ type: "doc_link", weight: 0.1 })]);
    expect(d.score).toBe(10);
    expect(d.status).toBe("unmapped");
  });

  it("signals without any target are ignored for primary determination", () => {
    const d = decide([
      { type: "repo_name", weight: 0.9, repoId: null, specId: null },
    ]);
    expect(d.primaryRepoId).toBeUndefined();
    expect(d.primarySpecId).toBeUndefined();
    expect(d.score).toBe(0);
    expect(d.status).toBe("unmapped");
  });
});

describe("match_decision_engine — LLM-only guardrail", () => {
  it("LLM-only signals can never produce auto_linked, even at maximum weight", () => {
    const d = decide([
      s({ type: "llm_semantic_support", weight: 1.0 }),
      s({ type: "llm_semantic_support", weight: 1.0 }),
      s({ type: "llm_semantic_support", weight: 1.0 }),
    ]);
    // raw = 1.0 * 100 * 0.5 * 3 = 150 → capped to 100
    expect(d.score).toBe(100);
    expect(d.status).toBe("needs_review");
    expect(d.explanation).toContain("llm-only");
    expect(d.explanation).toContain("guardrail");
  });

  it("a single LLM signal with score < 40 → unmapped (guardrail still applies)", () => {
    const d = decide([s({ type: "llm_semantic_support", weight: 0.5 })]);
    expect(d.score).toBe(25);
    expect(d.status).toBe("unmapped");
  });

  it("LLM signal mixed with one deterministic signal → guardrail does NOT apply", () => {
    const d = decide([
      s({ type: "llm_semantic_support", weight: 1.0 }),
      s({ type: "repo_url", weight: 0.7 }),
    ]);
    // 50 + 70 = 120 → capped 100
    expect(d.score).toBe(100);
    expect(d.status).toBe("auto_linked");
    expect(d.explanation).not.toContain("llm-only");
  });
});

describe("match_decision_engine — conflicting signals", () => {
  it("two repos with similar high scores → demoted to needs_review (conflict)", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.75, repoId: REPO_A }),
      s({ type: "repo_url", weight: 0.7, repoId: REPO_B }),
    ]);
    expect(d.score).toBe(75);
    expect(d.status).toBe("needs_review");
    expect(d.primaryRepoId).toBe(REPO_A);
    expect(d.explanation).toContain("repo-conflict");
  });

  it("two repos with a clear winner (gap >= 15) → auto_linked", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.9, repoId: REPO_A }),
      s({ type: "service_name", weight: 0.5, repoId: REPO_B }),
    ]);
    expect(d.score).toBe(90);
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe(REPO_A);
  });

  it("conflict guardrail does not apply if both targets are below the auto_linked threshold (still needs_review)", () => {
    const d = decide([
      s({ type: "doc_link", weight: 0.5, repoId: REPO_A }),
      s({ type: "doc_link", weight: 0.45, repoId: REPO_B }),
    ]);
    expect(d.score).toBe(50);
    expect(d.status).toBe("needs_review");
  });

  it("G5: two strong signals (0.8 + 0.7) at the SAME repo → auto_linked (no false-conflict demotion)", () => {
    // Audit gap: ensure the conflict guardrail only triggers across different
    // targets. Two strong signals pointing at the same repo must aggregate
    // cleanly into auto_linked, not be split by the conflict-gap heuristic.
    const d = decide([
      s({ type: "repo_url", weight: 0.8, repoId: REPO_A }),
      s({ type: "file_path", weight: 0.7, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(100); // 80 + 70 capped at 100
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe(REPO_A);
    expect(d.explanation).not.toContain("conflict");
  });

  it("G5: spec equivalent — two strong signals (0.8 + 0.7) at the SAME spec → auto_linked", () => {
    const SPEC_A = "spec-a";
    const d = decide([
      s({ type: "spec_endpoint", weight: 0.8, specId: SPEC_A }),
      s({ type: "operation_id", weight: 0.7, specId: SPEC_A }),
    ]);
    expect(d.status).toBe("auto_linked");
    expect(d.primarySpecId).toBe(SPEC_A);
    expect(d.explanation).not.toContain("conflict");
  });
});

describe("match_decision_engine — rename-divergence case", () => {
  it("doc references stale path (low weight) + repo_name match (medium) → needs_review (no clear strong signal)", () => {
    // Doc says "old/path/foo.go" — file was renamed; the resolver assigns weight 0.25 for the stale match.
    // Title contains repo name (weight 0.4). Combined signal is 65 — below auto_linked threshold.
    const d = decide([
      s({ type: "file_path", weight: 0.25, value: "old/path/foo.go" }),
      s({ type: "repo_name", weight: 0.4 }),
    ]);
    expect(d.score).toBe(65);
    expect(d.status).toBe("needs_review");
  });

  it("rename divergence pushes score below threshold → demotes from auto_linked even if repo is correct", () => {
    // What would have been a strong file_path match (0.9) is now 0.2 because the file moved.
    const stale = decide([s({ type: "file_path", weight: 0.2 })]);
    const fresh = decide([s({ type: "file_path", weight: 0.9 })]);
    expect(stale.status).toBe("unmapped");
    expect(fresh.status).toBe("auto_linked");
  });
});

describe("match_decision_engine — title-collision case", () => {
  it("page title matches multiple repos via service_name → conflict → needs_review", () => {
    // Title 'user service' matches both 'user-service-v1' and 'user-service-v2'.
    const d = decide([
      s({ type: "service_name", weight: 0.7, repoId: "user-service-v1" }),
      s({ type: "service_name", weight: 0.7, repoId: "user-service-v2" }),
    ]);
    expect(d.score).toBe(70);
    expect(d.status).toBe("needs_review");
    expect(d.primaryRepoId).toBe("user-service-v1");
    expect(d.explanation).toContain("repo-conflict");
  });

  it("title-collision broken by an additional discriminating signal → auto_linked to discriminator", () => {
    const d = decide([
      s({ type: "service_name", weight: 0.5, repoId: "user-service-v1" }),
      s({ type: "service_name", weight: 0.5, repoId: "user-service-v2" }),
      s({ type: "file_path", weight: 0.6, repoId: "user-service-v2" }),
    ]);
    expect(d.score).toBe(110 - 10); // capped to 100? no: v2 gets 50+60=110 → 100
    expect(d.score).toBe(100);
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe("user-service-v2");
  });
});

describe("match_decision_engine — spec primary", () => {
  it("a spec-targeting signal sets primarySpecId", () => {
    const d = decide([
      { type: "spec_endpoint", weight: 0.9, specId: SPEC_A, repoId: REPO_A },
      { type: "operation_id", weight: 0.4, specId: SPEC_A, repoId: REPO_A },
    ]);
    expect(d.primarySpecId).toBe(SPEC_A);
    expect(d.primaryRepoId).toBe(REPO_A);
    expect(d.status).toBe("auto_linked");
  });
});

describe("match_decision_engine — conflict scoping (N7)", () => {
  // Audit regression: conflict on the NON-primary side used to demote a strong
  // primary match to needs_review. A confident spec match should not be punished
  // because two unrelated repos in the same signal set happened to score close.
  it("strong primary spec is NOT demoted when the runner-up REPO is close (conflict scoped to spec side)", () => {
    const d = decide([
      // Spec has a single dominant signal — no spec ambiguity
      { type: "spec_endpoint", weight: 0.9, specId: SPEC_A, repoId: null },
      // Two repos that score close (40 vs 35) — would trip repoConflict
      { type: "file_path", weight: 0.4, repoId: REPO_A, specId: null },
      { type: "file_path", weight: 0.35, repoId: REPO_B, specId: null },
    ]);
    expect(d.primarySpecId).toBe(SPEC_A);
    expect(d.score).toBe(90);
    expect(d.status).toBe("auto_linked");
  });

  it("strong primary repo is NOT demoted when the runner-up SPEC is close (conflict scoped to repo side)", () => {
    const SPEC_B = "spec-b";
    const d = decide([
      // Repo has a single dominant signal — no repo ambiguity
      { type: "repo_url", weight: 0.9, repoId: REPO_A, specId: null },
      // Two specs that score close (40 vs 35) — would trip specConflict
      { type: "spec_schema", weight: 0.4, specId: SPEC_A, repoId: null },
      { type: "spec_schema", weight: 0.35, specId: SPEC_B, repoId: null },
    ]);
    expect(d.primaryRepoId).toBe(REPO_A);
    expect(d.score).toBe(90);
    expect(d.status).toBe("auto_linked");
  });

  it("conflict on the PRIMARY side still demotes (regression: don't accidentally disable conflict)", () => {
    const d = decide([
      // Two repos at the auto_linked threshold with gap < 15 — true repo conflict
      { type: "repo_url", weight: 0.8, repoId: REPO_A, specId: null },
      { type: "repo_url", weight: 0.75, repoId: REPO_B, specId: null },
    ]);
    expect(d.status).toBe("needs_review");
    expect(d.explanation).toContain("repo-conflict");
  });
});

describe("match_decision_engine — mixed-evidence boundary (T9)", () => {
  // Pin the LLM_FACTOR=0.5 multiplier behavior at the threshold edge: a weak deterministic
  // service_name (50pts) plus an LLM signal that on its own would be 70pts but is halved
  // to 35pts — sums to 85pts, just over the 70-pt auto-link threshold. The single
  // deterministic signal removes the LLM-only guardrail, so this *should* auto-link.
  it("service_name 0.5 + llm_semantic_support 0.7 → 50 + 35 = 85 → auto_linked", () => {
    const d = decide([
      s({ type: "service_name", weight: 0.5, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 0.7, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(85);
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe(REPO_A);
    // Guardrail does NOT trip — at least one deterministic signal is present.
    expect(d.explanation).not.toContain("llm-only");
  });

  it("service_name 0.3 + llm_semantic_support 0.7 → 30 + 35 = 65 → needs_review (just under threshold)", () => {
    // Symmetric near-miss: same evidence shape, deterministic weight slightly lower —
    // should land squarely in needs_review, not auto_linked.
    const d = decide([
      s({ type: "service_name", weight: 0.3, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 0.7, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(65);
    expect(d.status).toBe("needs_review");
  });
});

describe("match_decision_engine — CONFLICT_GAP=15 exact boundary (P1.1)", () => {
  // The conflict heuristic is `top - runnerUp < CONFLICT_GAP` — strict inequality.
  // Pin the exact transition at 14/15/16 so a future tweak surfaces as a test failure.

  it("gap = 14 → conflict, demote to needs_review", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.8, repoId: REPO_A }),
      s({ type: "repo_url", weight: 0.66, repoId: REPO_B }),
    ]);
    expect(d.score).toBe(80);
    expect(d.status).toBe("needs_review");
    expect(d.explanation).toContain("repo-conflict");
  });

  it("gap = 15 → NOT a conflict, auto_linked stands (boundary is strict <)", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.8, repoId: REPO_A }),
      s({ type: "repo_url", weight: 0.65, repoId: REPO_B }),
    ]);
    expect(d.score).toBe(80);
    expect(d.status).toBe("auto_linked");
    expect(d.explanation).not.toContain("conflict");
  });

  it("gap = 16 → clearly no conflict", () => {
    const d = decide([
      s({ type: "repo_url", weight: 0.8, repoId: REPO_A }),
      s({ type: "repo_url", weight: 0.64, repoId: REPO_B }),
    ]);
    expect(d.status).toBe("auto_linked");
    expect(d.explanation).not.toContain("conflict");
  });
});

describe("match_decision_engine — LLM-only guardrail boundary (P1.1)", () => {
  // Existing coverage pins the "max weight 100 → still needs_review" case, but not
  // the threshold edges where the guardrail meets unmapped/needs_review boundaries.

  it("LLM-only score = 40 (NEEDS_REVIEW threshold) → needs_review", () => {
    const d = decide([s({ type: "llm_semantic_support", weight: 0.8 })]);
    // 0.8 * 100 * 0.5 = 40 — exactly at the lower bound of needs_review band.
    expect(d.score).toBe(40);
    expect(d.status).toBe("needs_review");
    expect(d.explanation).toContain("llm-only");
  });

  it("LLM-only score just below 40 → unmapped (guardrail still applies, but score gate fires first)", () => {
    const d = decide([s({ type: "llm_semantic_support", weight: 0.78 })]);
    // 0.78 * 100 * 0.5 = 39 → strictly less than 40
    expect(d.score).toBe(39);
    expect(d.status).toBe("unmapped");
  });

  it("LLM-only score = 70 (would-be AUTO threshold) stays needs_review (guardrail wins over threshold)", () => {
    const d = decide([
      s({ type: "llm_semantic_support", weight: 1.0, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 0.4, repoId: REPO_A }),
    ]);
    // 1.0 * 50 + 0.4 * 50 = 70 — at the auto_linked threshold but allLLM=true → cap at needs_review.
    expect(d.score).toBe(70);
    expect(d.status).toBe("needs_review");
    expect(d.explanation).toContain("llm-only");
  });
});

describe("match_decision_engine — mixed weak-det + LLM, full-band coverage (P1.2)", () => {
  // Existing T9 pair pins LLM_FACTOR against UPWARD drift (raise factor → 65 jumps
  // to auto_linked, T9 second test breaks). These add the symmetric DOWNWARD-drift
  // and multi-weak-deterministic patterns that real pilot pages produce.

  it("weak-det 0.2 + llm 1.0 → exactly 70 → auto_linked (pins LLM_FACTOR=0.5 against downward drift)", () => {
    // 0.2*100*1.0 + 1.0*100*0.5 = 20 + 50 = 70 — sits ON the auto_linked threshold.
    // If LLM_FACTOR drops to 0.4, score becomes 60 → needs_review and this test breaks.
    // Combined with T9, this pins LLM_FACTOR in both directions at the threshold edge.
    const d = decide([
      s({ type: "service_name", weight: 0.2, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 1.0, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(70);
    expect(d.status).toBe("auto_linked");
    expect(d.explanation).not.toContain("llm-only");
  });

  it("weak-det 0.19 + llm 1.0 → 69 → needs_review (one point below threshold)", () => {
    const d = decide([
      s({ type: "service_name", weight: 0.19, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 1.0, repoId: REPO_A }),
    ]);
    expect(d.score).toBe(69);
    expect(d.status).toBe("needs_review");
  });

  it("two weak-det (0.2 + 0.2) + llm 0.5 → 65 → needs_review (multi-signal review-band pattern)", () => {
    // Realistic pilot shape: two weak deterministic hints "agree" (same repo) plus
    // LLM context. Neither hint alone is strong; combined they're still in the
    // review band even with a moderate LLM nudge. Pins the engine's behaviour
    // for a common pilot scenario where reviewers need to confirm the link.
    const d = decide([
      s({ type: "service_name", weight: 0.2, repoId: REPO_A }),
      s({ type: "file_path", weight: 0.2, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 0.5, repoId: REPO_A }),
    ]);
    // 20 + 20 + 25 = 65
    expect(d.score).toBe(65);
    expect(d.status).toBe("needs_review");
    expect(d.primaryRepoId).toBe(REPO_A);
    // Guardrail does NOT trip — at least one deterministic signal is present.
    expect(d.explanation).not.toContain("llm-only");
  });
});

describe("match_decision_engine — determinism", () => {
  it("same input produces the same output across calls", () => {
    const input: EngineSignal[] = [
      s({ type: "repo_url", weight: 0.4, repoId: REPO_A }),
      s({ type: "file_path", weight: 0.3, repoId: REPO_A }),
      s({ type: "llm_semantic_support", weight: 0.5, repoId: REPO_A }),
    ];
    const a = decide(input);
    const b = decide(input);
    const c = decide([...input].reverse());
    expect(a).toEqual(b);
    expect(a.status).toEqual(c.status);
    expect(a.score).toEqual(c.score);
    expect(a.primaryRepoId).toEqual(c.primaryRepoId);
  });
});
