import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  generateDocUpdateDraft,
  buildDrafterPrompt,
  checkSupersedeNeeded,
  DEFAULT_DRAFTER_POLICY,
  DrafterContext,
  PageBodyFetcher,
} from "../../jobs/generateDocUpdateDraft.js";
import { InMemoryTokenLedger } from "../../jobs/proposalDrafterUtils.js";

// F3 (B1) — drafter worker tests.
//
// Strategy: build a fully mocked DrafterContext (every dependency is an
// interface) and exercise every branch of generateDocUpdateDraft. The
// orchestrator's job is to make the right decisions; the unit tests for
// the individual helpers live in proposalDrafterUtils.test.ts.
//
// SOLID dividend: each abstain path is a single test that swaps ONE
// dependency. Reading the test names is reading the abstain matrix.

// ────────────────────────────────────────────────────────────────────
// Test helpers — mock builders
// ────────────────────────────────────────────────────────────────────

const PROPOSAL_ID = "prop-1";
const ORG_ID = "org-1";
const PAGE_ID = "page-cf-123";

interface MockPrismaState {
  proposal: Record<string, unknown> | null;
  match: Record<string, unknown> | null;
  docSource: Record<string, unknown> | null;
  confluencePage: Record<string, unknown> | null;
  freshness: Record<string, unknown> | null;
  settings: Record<string, unknown> | null;
  events: Record<string, unknown>[];
  signals: Record<string, unknown>[];
  updates: Record<string, unknown>[];
}

function buildPrismaMock(state: MockPrismaState) {
  return {
    docUpdateProposal: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id !== state.proposal?.id) return null;
        return {
          ...state.proposal,
          match: state.match,
          docSource: { ...state.docSource, confluencePage: state.confluencePage },
        };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        state.updates.push({ id: where.id, ...data });
        if (state.proposal && state.proposal.id === where.id) {
          Object.assign(state.proposal, data);
        }
        return state.proposal;
      }),
    },
    docFreshnessState: {
      findUnique: vi.fn(async () => state.freshness),
    },
    organizationSettings: {
      findUnique: vi.fn(async () => state.settings),
    },
    repoChangeEvent: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        return state.events.filter((e) => where.id.in.includes(e["id"] as string));
      }),
    },
    specChangeSignal: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        return state.signals.filter((s) => where.id.in.includes(s["id"] as string));
      }),
    },
  };
}

function baseState(over: Partial<MockPrismaState> = {}): MockPrismaState {
  return {
    proposal: {
      id: PROPOSAL_ID,
      orgId: ORG_ID,
      matchId: "match-1",
      docSourceId: "ds-1",
      status: "open",
      relatedEventIds: ["evt-1"],
      draftBody: null,
      draftBodyHash: null,
      draftedAt: null,
      draftEventIds: [],
      draftSignalIds: [],
      draftModel: null,
      draftError: null,
    },
    match: {
      id: "match-1",
      status: "auto_linked",
      score: 90,
      repoId: "repo-1",
      specId: null,
    },
    docSource: {
      id: "ds-1",
      title: "Widgets API",
      evergreen: false,
    },
    confluencePage: { confluencePageId: PAGE_ID },
    freshness: { evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1"] },
    settings: { noLLMMode: false, docBodyToLLM: true, drafterTokenBudgetPerHour: 10000 },
    events: [{ id: "evt-1", commitHeadline: "feat: rename /widgets to /items", authorLogin: "alice", authoredAt: new Date("2026-05-10T00:00:00Z") }],
    signals: [{ id: "sig-1", changeType: "endpoint_removed", pointer: "GET /widgets", before: { method: "GET", path: "/widgets" }, after: null }],
    updates: [],
    ...over,
  };
}

function buildCtx(state: MockPrismaState, opts: {
  callClaude?: (system: string, user: string) => Promise<string>;
  fetchPageBody?: PageBodyFetcher["fetchPageBody"];
  now?: () => Date;
  ledger?: InMemoryTokenLedger;
} = {}): { ctx: DrafterContext; prismaMock: ReturnType<typeof buildPrismaMock>; logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } } {
  const prismaMock = buildPrismaMock(state);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const ctx: DrafterContext = {
    prisma: prismaMock as unknown as DrafterContext["prisma"],
    fetcher: {
      fetchPageBody: opts.fetchPageBody ?? vi.fn(async () => "<p>current body</p>"),
    },
    callClaude: opts.callClaude ?? vi.fn(async () =>
      "<p>updated body</p>\n\nSources: events=[evt-1], signals=[sig-1]"),
    ledger: opts.ledger ?? new InMemoryTokenLedger(),
    policy: DEFAULT_DRAFTER_POLICY,
    now: opts.now ?? (() => new Date("2026-05-13T12:00:00Z")),
    logger,
  };
  return { ctx, prismaMock, logger };
}

// ────────────────────────────────────────────────────────────────────
// Happy path
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — happy path", () => {
  it("loads context, calls Claude, validates output, persists draftBody", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state);

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    if (result.outcome === "drafted") {
      expect(result.tokenUsage).toBeGreaterThan(0);
      expect(result.bodyHash).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(prismaMock.docUpdateProposal.update).toHaveBeenCalledOnce();
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    expect(updateArgs.where.id).toBe(PROPOSAL_ID);
    expect(updateArgs.data.draftBody).toMatch(/<p>updated body<\/p>/);
    expect(updateArgs.data.draftEventIds).toEqual(["evt-1"]);
    expect(updateArgs.data.draftSignalIds).toEqual(["sig-1"]);
    expect(updateArgs.data.draftModel).toBe(DEFAULT_DRAFTER_POLICY.draftModel);
    expect(updateArgs.data.draftedAt).toBeInstanceOf(Date);
    expect(updateArgs.data.draftError).toBeNull();
  });

  it("records token usage against the ledger after a successful draft", async () => {
    const ledger = new InMemoryTokenLedger();
    const { ctx } = buildCtx(baseState(), { ledger });

    await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    // Pass `ctx.now()` as the `now` arg so the window check uses the same
    // mocked clock the drafter used when recording. Without this, real
    // wall-clock time can drift past `ctx.now() + windowMs` and silently
    // filter the entry out — the test would then flake based on what
    // time of day it ran.
    const used = await ledger.totalInWindow(
      ORG_ID,
      DEFAULT_DRAFTER_POLICY.tokenBudgetWindowMs,
      ctx.now(),
    );
    expect(used).toBeGreaterThan(0);
  });
});

// ────────────────────────────────────────────────────────────────────
// Abstain paths — every reason has its own test
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — abstain gates", () => {
  it("noop-not-found when proposal does not exist", async () => {
    const state = baseState({ proposal: null });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, "missing");
    expect(result.outcome).toBe("noop-not-found");
  });

  it("noop-status when proposal status is not 'open'", async () => {
    const state = baseState({ proposal: { ...baseState().proposal, status: "applied" } });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("noop-status");
    if (result.outcome === "noop-status") expect(result.observedStatus).toBe("applied");
  });

  it("abstains with 'no-consent' when noLLMMode=true", async () => {
    const state = baseState({ settings: { noLLMMode: true, docBodyToLLM: true, drafterTokenBudgetPerHour: 10000 } });
    const { ctx, prismaMock } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("no-consent");
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    expect(updateArgs.data.draftError).toBe("no-consent");
  });

  it("abstains with 'no-consent' when docBodyToLLM=false (the trust gate)", async () => {
    const state = baseState({ settings: { noLLMMode: false, docBodyToLLM: false, drafterTokenBudgetPerHour: 10000 } });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("no-consent");
  });

  it("abstains with 'low-confidence' when match.score < 70", async () => {
    const state = baseState({
      match: { ...baseState().match, score: 55 },
    });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("low-confidence");
  });

  it("abstains with 'missing-target' when match has neither repoId nor specId", async () => {
    const state = baseState({ match: { ...baseState().match, repoId: null, specId: null } });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("missing-target");
  });

  it("abstains with 'evergreen' when DocSource.evergreen=true", async () => {
    const state = baseState({ docSource: { ...baseState().docSource, evergreen: true } });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("evergreen");
  });

  it("abstains with 'budget-exhausted' when ledger usage exceeds the cap", async () => {
    const ledger = new InMemoryTokenLedger();
    await ledger.recordUsage(ORG_ID, 10_000, new Date("2026-05-13T11:30:00Z"));
    const { ctx } = buildCtx(baseState(), { ledger });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("budget-exhausted");
  });

  it("abstains with 'fetch-failed' when fetcher throws", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () => {
        throw new Error("Confluence 503");
      }),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("fetch-failed");
      expect(result.detail).toContain("503");
    }
  });

  it("abstains with 'fetch-failed' when fetcher returns null", async () => {
    const { ctx } = buildCtx(baseState(), {
      fetchPageBody: vi.fn(async () => null),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("fetch-failed");
  });

  it("abstains with 'macro-bearing' when current body has <ac:*>", async () => {
    const { ctx } = buildCtx(baseState(), {
      fetchPageBody: vi.fn(async () => `<p>some text</p><ac:structured-macro ac:name="info"/>`),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("macro-bearing");
  });

  it("abstains with 'oversized' when current body exceeds the cap", async () => {
    const huge = "<p>" + "x".repeat(DEFAULT_DRAFTER_POLICY.draftMaxBytes + 1) + "</p>";
    const { ctx } = buildCtx(baseState(), {
      fetchPageBody: vi.fn(async () => huge),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("oversized");
  });

  it("abstains with 'invalid-output' when Claude returns malformed XHTML", async () => {
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () => "<p>unclosed\n\nSources: events=[evt-1], signals=[sig-1]"),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("invalid-output");
  });

  it("abstains with 'invalid-output' when Claude returns output with <ac:*>", async () => {
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        `<p>fine</p><ac:macro/>\n\nSources: events=[evt-1], signals=[sig-1]`),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("macro-bearing");
  });

  it("abstains with 'invalid-output' when Claude invents source ids (traceability gate)", async () => {
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        `<p>updated</p>\n\nSources: events=[evt-INVENTED], signals=[sig-1]`),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("invalid-output");
      expect(result.detail).toContain("evt-INVENTED");
    }
  });

  it("abstains with 'invalid-output' when callClaude throws", async () => {
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () => {
        throw new Error("Claude 429");
      }),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("invalid-output");
      expect(result.detail).toContain("429");
    }
  });
});

// ────────────────────────────────────────────────────────────────────
// Idempotency
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — idempotency", () => {
  it("noop-idempotent when existing draft matches current evidence", async () => {
    const state = baseState();
    // Existing draft was generated against the same evidence set.
    state.proposal = {
      ...state.proposal,
      draftBody: "<p>previously drafted</p>",
      draftEventIds: ["evt-1"],
      draftSignalIds: ["sig-1"],
    };
    const callClaude = vi.fn();
    const { ctx, prismaMock } = buildCtx(state, { callClaude });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("noop-idempotent");
    expect(callClaude).not.toHaveBeenCalled();
    expect(prismaMock.docUpdateProposal.update).not.toHaveBeenCalled();
  });

  it("re-drafts when existing draft evidence differs from current freshness evidence", async () => {
    const state = baseState();
    state.proposal = {
      ...state.proposal,
      draftBody: "<p>old draft</p>",
      draftEventIds: ["evt-OLD"],
      draftSignalIds: ["sig-OLD"],
    };
    // current freshness evidence is different
    state.freshness = { evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1"] };
    const callClaude = vi.fn(async () =>
      "<p>new draft</p>\n\nSources: events=[evt-1], signals=[sig-1]");
    const { ctx } = buildCtx(state, { callClaude });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    expect(callClaude).toHaveBeenCalledOnce();
  });
});

// ────────────────────────────────────────────────────────────────────
// Sources-footer behavior
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — Sources-footer handling", () => {
  it("strips the Sources line before validating the body but persists it back", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: vi.fn(async () =>
        "<h2>Endpoints</h2><p>GET /items</p>\n\nSources: events=[evt-1], signals=[sig-1]"),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    const persisted = updateArgs.data.draftBody as string;
    // Body part should include the heading.
    expect(persisted).toMatch(/<h2>Endpoints<\/h2>/);
    // Footer should also be present (either echoed by the model or appended).
    expect(persisted).toMatch(/Sources: events=\[evt-1\], signals=\[sig-1\]/);
  });

  it("appends a Sources footer when the model omits it (defensive)", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: vi.fn(async () => "<p>no footer here</p>"),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    const persisted = updateArgs.data.draftBody as string;
    expect(persisted).toMatch(/Sources: events=\[/);
  });
});

// ────────────────────────────────────────────────────────────────────
// Trust-gate invariants — observable cross-cutting behavior
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — trust-gate invariants", () => {
  it("never calls Claude when docBodyToLLM=false (consent gate is the FIRST barrier)", async () => {
    const state = baseState({
      settings: { noLLMMode: false, docBodyToLLM: false, drafterTokenBudgetPerHour: 10000 },
    });
    const callClaude = vi.fn();
    const fetchPageBody = vi.fn(async () => "<p>x</p>");
    const { ctx } = buildCtx(state, { callClaude, fetchPageBody });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(callClaude).not.toHaveBeenCalled();
    // The consent gate runs BEFORE any I/O, including the page fetch — we
    // don't even touch Confluence when consent is missing.
    expect(fetchPageBody).not.toHaveBeenCalled();
  });

  it("never fetches the page when match score is below threshold", async () => {
    const state = baseState({
      match: { ...baseState().match, score: 50 },
    });
    const fetchPageBody = vi.fn(async () => "<p>x</p>");
    const { ctx } = buildCtx(state, { fetchPageBody });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(fetchPageBody).not.toHaveBeenCalled();
  });

  it("never calls Claude when current body contains <ac:*> macros", async () => {
    const callClaude = vi.fn();
    const { ctx } = buildCtx(baseState(), {
      callClaude,
      fetchPageBody: vi.fn(async () => `<p>x</p><ac:macro/>`),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(callClaude).not.toHaveBeenCalled();
  });

  it("never records token usage when the call is abstained (no spurious budget consumption)", async () => {
    const ledger = new InMemoryTokenLedger();
    const state = baseState({ docSource: { ...baseState().docSource, evergreen: true } });
    const { ctx } = buildCtx(state, { ledger });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    const used = await ledger.totalInWindow(ORG_ID, DEFAULT_DRAFTER_POLICY.tokenBudgetWindowMs);
    expect(used).toBe(0);
  });
});

// ────────────────────────────────────────────────────────────────────
// Pure-function helpers
// ────────────────────────────────────────────────────────────────────

describe("buildDrafterPrompt", () => {
  it("includes the doc title, current body, match confidence, and IDs of each evidence row", () => {
    const prompt = buildDrafterPrompt({
      docTitle: "Widgets API",
      currentBody: "<h2>X</h2>",
      matchStatus: "auto_linked",
      matchScore: 78,
      events: [
        { id: "evt-A", commitHeadline: "feat: x", authoredAt: new Date("2026-05-01T00:00:00Z") },
      ],
      signals: [
        { id: "sig-A", changeType: "endpoint_removed", pointer: "GET /x", before: { a: 1 }, after: null },
      ],
    });
    expect(prompt).toMatch(/DOCUMENTATION PAGE: "Widgets API"/);
    expect(prompt).toMatch(/auto_linked \(confidence 78\/100\)/);
    expect(prompt).toContain("<h2>X</h2>");
    expect(prompt).toMatch(/id=evt-A/);
    expect(prompt).toMatch(/id=sig-A/);
    expect(prompt).toMatch(/endpoint_removed at GET \/x/);
  });

  it("renders '(none)' for empty event and signal lists", () => {
    const prompt = buildDrafterPrompt({
      docTitle: "X",
      currentBody: "<p>x</p>",
      matchStatus: "confirmed",
      matchScore: null,
      events: [],
      signals: [],
    });
    expect(prompt).toMatch(/EVIDENCE — commits since this doc was last updated:\n  \(none\)/);
    expect(prompt).toMatch(/EVIDENCE — breaking spec change signals:\n  \(none\)/);
  });
});

describe("checkSupersedeNeeded", () => {
  it("returns null when proposal has no existing draft (drafter is on its first run)", () => {
    expect(
      checkSupersedeNeeded({
        proposalId: "p", orgId: "o", matchId: "m", docSourceId: "ds",
        status: "open", matchScore: 90, matchStatus: "auto_linked",
        matchRepoId: "r", matchSpecId: null,
        evergreen: false, confluencePageId: "cf",
        docSourceTitle: "T",
        relatedEventIds: [], existingDraftBody: null,
        existingDraftEventIds: [], existingDraftSignalIds: [],
        evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1"],
      } as Parameters<typeof checkSupersedeNeeded>[0]),
    ).toBeNull();
  });

  it("returns null when previous evidence still mostly overlaps with current", () => {
    expect(
      checkSupersedeNeeded({
        existingDraftBody: "<p>x</p>",
        existingDraftEventIds: ["evt-1", "evt-2", "evt-3", "evt-4"],
        existingDraftSignalIds: [],
        evidenceEventIds: ["evt-1", "evt-2", "evt-3"],   // 3 of 4 still there → 25% churn
        evidenceSignalIds: [],
      } as Parameters<typeof checkSupersedeNeeded>[0]),
    ).toBeNull();
  });

  it("returns a reason string when >50% of previous evidence is no longer current", () => {
    const result = checkSupersedeNeeded({
      existingDraftBody: "<p>x</p>",
      existingDraftEventIds: ["evt-1", "evt-2", "evt-3", "evt-4"],
      existingDraftSignalIds: [],
      evidenceEventIds: ["evt-NEW-A", "evt-NEW-B"],
      evidenceSignalIds: [],
    } as Parameters<typeof checkSupersedeNeeded>[0]);
    expect(result).not.toBeNull();
    expect(result).toMatch(/evidence churn/);
  });
});
