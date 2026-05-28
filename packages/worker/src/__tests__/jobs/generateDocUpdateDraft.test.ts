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
import type { CallClaudeUsage } from "../../integrations/claude.client.js";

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
  // A1 — captures DrafterRunLog.create payloads so cache-token wiring
  // can be asserted by the cache-telemetry tests.
  runLogs: Record<string, unknown>[];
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
    // A1 — DrafterRunLog persistence assertions. The writeRunLog call site
    // is wrapped in try/catch that swallows errors, so without this mock
    // missing-table errors would be silently logged and the test would
    // not catch missing cache-token wiring.
    drafterRunLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.runLogs.push(data);
        return data;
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
      // L1 default — drafter abstains on macros unless this is true.
      allowMacroStrip: false,
    },
    confluencePage: { confluencePageId: PAGE_ID },
    freshness: { evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1"] },
    settings: { noLLMMode: false, docBodyToLLM: true, drafterTokenBudgetPerHour: 10000 },
    events: [{ id: "evt-1", commitHeadline: "feat: rename /widgets to /items", authorLogin: "alice", authoredAt: new Date("2026-05-10T00:00:00Z") }],
    signals: [{ id: "sig-1", changeType: "endpoint_removed", pointer: "GET /widgets", before: { method: "GET", path: "/widgets" }, after: null }],
    updates: [],
    runLogs: [],
    ...over,
  };
}

function buildCtx(state: MockPrismaState, opts: {
  // A1 — callClaude now returns { text, usage? } so the orchestrator can
  // forward prompt-cache telemetry to DrafterRunLog. Default mock returns
  // empty usage; specific tests override to assert cache-token wiring.
  callClaude?: (system: string, user: string, maxTokens?: number, model?: string) => Promise<{ text: string; usage?: CallClaudeUsage }>;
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
    // Win #14: Claude now returns a JSON patch document, not a free-text
    // body. Default mock: a single replace patch that turns "current body"
    // into "updated body" + the Sources object.
    // A1: wrapped in the new { text, usage } tuple shape.
    callClaude: opts.callClaude ?? vi.fn(async () => ({
      text: JSON.stringify({
        patches: [{ op: "replace", find: "<p>current body</p>", with: "<p>updated body</p>" }],
        sources: { events: ["evt-1"], signals: ["sig-1"] },
      }),
      usage: {},
    })),
    ledger: opts.ledger ?? new InMemoryTokenLedger(),
    policy: DEFAULT_DRAFTER_POLICY,
    now: opts.now ?? (() => new Date("2026-05-13T12:00:00Z")),
    logger,
  };
  return { ctx, prismaMock, logger };
}

/** Win #14 — helper to build the JSON patch document mock callClaude returns.
 *  A1 — returns the new { text, usage } tuple shape; pass `usage` to
 *  override (e.g. simulate prompt-cache hits in cache-telemetry tests). */
function mockPatchOutput(opts: {
  patches?: { op: "replace"; find: string; with: string }[];
  sourceEventIds?: string[];
  sourceSignalIds?: string[];
  usage?: CallClaudeUsage;
} = {}): { text: string; usage: CallClaudeUsage } {
  return {
    text: JSON.stringify({
      patches: opts.patches ?? [
        { op: "replace", find: "<p>current body</p>", with: "<p>updated body</p>" },
      ],
      sources: {
        events: opts.sourceEventIds ?? ["evt-1"],
        signals: opts.sourceSignalIds ?? ["sig-1"],
      },
    }),
    usage: opts.usage ?? {},
  };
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
// max_tokens cap — the Claude response size is sized to `consent.maxBodyBytes`
// (replaces the pre-fix hardcoded max_tokens=2000 cliff that was truncating
// mid-attribute on long pages and producing `invalid-output` abstains).
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — Claude max_tokens cap", () => {
  it("passes a max_tokens derived from consent.maxBodyBytes to ctx.callClaude", async () => {
    const state = baseState();
    const callClaude = vi.fn(async () => mockPatchOutput());
    const { ctx } = buildCtx(state, { callClaude });

    await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(callClaude).toHaveBeenCalledOnce();
    const [, , maxTokens] = callClaude.mock.calls[0]!;
    // Default consent.maxBodyBytes = MAX_DRAFT_BODY_BYTES (100KB).
    // Formula: ceil(100_000 / 3) + 1024 = 34_358.
    expect(maxTokens).toBe(34_358);
  });

  it("scales the cap with the per-org drafterMaxBodyBytes override", async () => {
    const overrideBytes = 25_000;
    const state = baseState({
      settings: {
        noLLMMode: false,
        docBodyToLLM: true,
        drafterTokenBudgetPerHour: 10_000,
        // K3 per-org override — drafter must use this, not the default cap.
        drafterMaxBodyBytes: overrideBytes,
      },
    });
    const callClaude = vi.fn(async () => mockPatchOutput());
    const { ctx } = buildCtx(state, { callClaude });

    await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(callClaude).toHaveBeenCalledOnce();
    const [, , maxTokens] = callClaude.mock.calls[0]!;
    // ceil(25_000 / 3) + 1024 = 8_334 + 1024 = 9_358.
    expect(maxTokens).toBe(9_358);
  });

  it("always passes a cap above the pre-fix 2000 cliff (regression guard)", async () => {
    const state = baseState();
    const callClaude = vi.fn(async () => mockPatchOutput());
    const { ctx } = buildCtx(state, { callClaude });

    await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    const [, , maxTokens] = callClaude.mock.calls[0]!;
    // The bug: hardcoded 2000 truncated 6KB outputs mid-attribute. The
    // fix must always produce a cap materially larger so this regression
    // cannot recur silently.
    expect(maxTokens).toBeGreaterThan(2_000);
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

  it("abstains with 'low-confidence' when match.score < threshold", async () => {
    // Default threshold lowered to 30 (sprint 2026-05); use a score
    // clearly below it so the assertion stays threshold-agnostic.
    const state = baseState({
      match: { ...baseState().match, score: 20 },
    });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("low-confidence");
  });

  it("DOES draft when match.score is at or above threshold (post-2026-05 default 30)", async () => {
    // Sanity for the threshold drop: score 35 used to abstain at 70 but
    // now drafts (assuming all other gates pass). Locks the new default
    // so a future revert is loud.
    const state = baseState({
      match: { ...baseState().match, score: 35 },
    });
    const { ctx } = buildCtx(state);
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).not.toBe("abstained");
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

  // L2 changed the default: macro-bearing pages used to abstain, now
  // they use sentinel preservation. The "abstain on macros" path remains
  // only as a fallback when L2's reinjectMacros throws (sentinel
  // mismatch) — covered by its own test below. There's no longer a way
  // to make B1 abstain on macros directly through the body alone.

  // L1 — when docSource.allowMacroStrip=true, the drafter proceeds on a
  // macro-bearing page and persists `draftStrippedMacros=true` on the
  // proposal so the diff view warns the reviewer.
  it("L1 — proceeds on macro-bearing body when allowMacroStrip=true; persists draftStrippedMacros=true", async () => {
    const state = baseState({
      docSource: {
        id: "ds-1",
        title: "Widgets API",
        evergreen: false,
        allowMacroStrip: true,
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () =>
        `<p>doc body</p><ac:structured-macro ac:name="info"/>`,
      ),
      // L1 path: bodyForLLM is the raw body with macros. Patches replace
      // the whole content (stripping the macro).
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            {
              op: "replace",
              find: `<p>doc body</p><ac:structured-macro ac:name="info"/>`,
              with: `<p>rewritten without macro</p>`,
            },
          ],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    // The persisted proposal carries the flag so the diff view warns.
    const updateArgs = (state.updates[state.updates.length - 1] ?? {}) as {
      draftStrippedMacros?: boolean;
    };
    expect(updateArgs.draftStrippedMacros).toBe(true);
  });

  // L1 — macro-free body + allowMacroStrip=true → drafter still proceeds,
  // but draftStrippedMacros stays false (nothing was stripped).
  it("L1 — allowMacroStrip=true + macro-free body → draftStrippedMacros=false", async () => {
    const state = baseState({
      docSource: {
        id: "ds-1",
        title: "Widgets API",
        evergreen: false,
        allowMacroStrip: true,
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () => "<p>just prose</p>"),
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [{ op: "replace", find: "<p>just prose</p>", with: "<p>refined</p>" }],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    const updateArgs = (state.updates[state.updates.length - 1] ?? {}) as {
      draftStrippedMacros?: boolean;
    };
    expect(updateArgs.draftStrippedMacros).toBe(false);
  });

  // L2 — when allowMacroStrip=false (default) AND the page has macros,
  // the drafter now uses sentinel-preservation instead of abstaining.
  // This supersedes the prior "abstain on macro-bearing" behavior for
  // the common case.
  it("L2 — allowMacroStrip=false + macro-bearing → drafter drafts with sentinels, re-injects macros", async () => {
    const state = baseState();
    const macro = '<ac:structured-macro ac:name="info"/>';
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () =>
        `<p>before</p>${macro}<p>after</p>`,
      ),
      // Real Claude would generate prose around the sentinel. We mock it
      // preserving the sentinel verbatim — that's the contract the system
      // prompt asks for.
      callClaude: vi.fn(async (_system: string, user: string) => {
        // L2 trust verify: the user message MUST contain the sentinel,
        // and MUST NOT contain the original macro text (we sanitized).
        expect(user).toContain("ANTATLAS-MACRO-0");
        expect(user).not.toContain('ac:name="info"');
        // Patches transform the sanitized body
        // `<p>before</p><!--ANTATLAS-MACRO-0--><p>after</p>`
        // into `<p>updated before</p><!--ANTATLAS-MACRO-0--><p>updated after</p>`
        // by replacing each paragraph independently — leaves the sentinel
        // intact in between.
        return mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>before</p>", with: "<p>updated before</p>" },
            { op: "replace", find: "<p>after</p>", with: "<p>updated after</p>" },
          ],
        });
      }),
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    // After re-injection, the persisted draftBody contains the ORIGINAL
    // macro (byte-for-byte) and NOT the sentinel.
    const updateArgs = (state.updates[state.updates.length - 1] ?? {}) as {
      draftBody?: string;
      draftStrippedMacros?: boolean;
    };
    expect(updateArgs.draftBody).toContain(macro);
    expect(updateArgs.draftBody).not.toContain("ANTATLAS-MACRO");
    // L1 flag stays false — we PRESERVED macros, didn't strip them.
    expect(updateArgs.draftStrippedMacros).toBe(false);
  });

  it("L2 — abstains with 'macro-sentinel-mismatch' when Claude drops a sentinel", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () =>
        `<p>x</p><ac:structured-macro ac:name="info"/><p>y</p>`,
      ),
      // Claude's patches REMOVE the sentinel — i.e. it dropped the macro.
      // After applying the patches, the body has no sentinel; reinjectMacros
      // detects the missing sentinel → abstain macro-sentinel-mismatch.
      // The sanitized body sent to Claude:
      //   <p>x</p><!--ANTATLAS-MACRO-0--><p>y</p>
      // Patch wipes everything including the sentinel.
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            {
              op: "replace",
              find: "<p>x</p><!--ANTATLAS-MACRO-0--><p>y</p>",
              with: "<p>updated</p>",
            },
          ],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("macro-sentinel-mismatch");
    }
  });

  it("L2 — abstains with 'macro-sentinel-mismatch' when Claude hallucinates a new sentinel id", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () =>
        `<p>x</p><ac:structured-macro ac:name="info"/><p>y</p>`,
      ),
      // Patches insert a sentinel with an invented id (42) that doesn't
      // match the input macros. reinjectMacros detects the unknown id and
      // abstains macro-sentinel-mismatch.
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            {
              op: "replace",
              find: "<p>x</p><!--ANTATLAS-MACRO-0--><p>y</p>",
              with: "<p>z</p><!--ANTATLAS-MACRO-42--><p>w</p>",
            },
          ],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("macro-sentinel-mismatch");
    }
  });

  // L1 still works when explicitly opted in — supersedes L2 sentinel
  // preservation (rewrite + strip, the user asked for it).
  it("L1 takes priority over L2 when allowMacroStrip=true (rewrite + strip, no sentinels)", async () => {
    const state = baseState({
      docSource: {
        id: "ds-1",
        title: "Widgets API",
        evergreen: false,
        allowMacroStrip: true,
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () =>
        `<p>x</p><ac:structured-macro ac:name="info"/><p>y</p>`,
      ),
      // Assert Claude received the RAW macro (no sentinel), because
      // allowMacroStrip=true means we're rewriting through the macro.
      callClaude: vi.fn(async (_system: string, user: string) => {
        expect(user).not.toContain("ANTATLAS-MACRO");
        expect(user).toContain('ac:name="info"');
        // L1 path: bodyForLLM is the raw macro-bearing body (no sentinels).
        // Patches strip the macro by replacing the whole body.
        return mockPatchOutput({
          patches: [
            {
              op: "replace",
              find: `<p>x</p><ac:structured-macro ac:name="info"/><p>y</p>`,
              with: `<p>rewritten</p>`,
            },
          ],
        });
      }),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    const updateArgs = (state.updates[state.updates.length - 1] ?? {}) as {
      draftStrippedMacros?: boolean;
    };
    expect(updateArgs.draftStrippedMacros).toBe(true);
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

  // K3 — per-org cap raises the threshold beyond the global default. A
  // body that would have abstained under the 100K default succeeds when
  // the org's drafterMaxBodyBytes is set to 200K.
  it("K3 — per-org drafterMaxBodyBytes override raises the cap (200KB org → 150KB body drafts OK)", async () => {
    const body150k = "<p>" + "x".repeat(150_000) + "</p>";
    const state = baseState({
      settings: {
        noLLMMode: false,
        docBodyToLLM: true,
        drafterTokenBudgetPerHour: 10000,
        drafterMaxBodyBytes: 200_000,
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () => body150k),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    // Drafter proceeds past the oversized gate. Subsequent abstain reasons
    // (macro-bearing on this body's content, etc.) are out of scope here;
    // assert the OUTCOME isn't "oversized".
    if (result.outcome === "abstained") {
      expect(result.reason).not.toBe("oversized");
    } else {
      expect(result.outcome).toBe("drafted");
    }
  });

  it("K3 — per-org drafterMaxBodyBytes override LOWERS the cap (50KB org → 80KB body abstains)", async () => {
    const body80k = "<p>" + "x".repeat(80_000) + "</p>";
    const state = baseState({
      settings: {
        noLLMMode: false,
        docBodyToLLM: true,
        drafterTokenBudgetPerHour: 10000,
        drafterMaxBodyBytes: 50_000,
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () => body80k),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("oversized");
      expect(result.detail).toContain("cap is 50000");
    }
  });

  it("K3 — falls back to global default (100K) when settings row has no override", async () => {
    // settings row exists but `drafterMaxBodyBytes` is null/undefined.
    const body110k = "<p>" + "x".repeat(110_000) + "</p>";
    const state = baseState({
      settings: {
        noLLMMode: false,
        docBodyToLLM: true,
        drafterTokenBudgetPerHour: 10000,
        // drafterMaxBodyBytes intentionally omitted
      },
    });
    const { ctx } = buildCtx(state, {
      fetchPageBody: vi.fn(async () => body110k),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("oversized");
  });

  it("abstains with 'invalid-output' when patches produce malformed XHTML", async () => {
    // Patches replace the original body with content that won't parse as XHTML.
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>current body</p>", with: "<p>unclosed" },
          ],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("invalid-output");
  });

  it("abstains with 'macro-bearing' when patches inject <ac:*> macros", async () => {
    // Patches add a Confluence macro tag — the post-apply body is rejected by
    // the forbidden-tag validator.
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>current body</p>", with: "<p>fine</p><ac:macro/>" },
          ],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") expect(result.reason).toBe("macro-bearing");
  });

  it("abstains with 'invalid-output' when Claude invents source ids (traceability gate)", async () => {
    const { ctx } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [{ op: "replace", find: "<p>current body</p>", with: "<p>updated</p>" }],
          sourceEventIds: ["evt-INVENTED"],
          sourceSignalIds: ["sig-1"],
        }),
      ),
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

  // T1 (Post-F3 follow-up) — operator-only diagnostic. When the per-org
  // flag drafterDebugLogRawOnFailure is true AND the validator rejects
  // Claude's output, the drafter emits a structured warn log with a
  // bounded slice of llmRaw. When the flag is false (default), it does
  // NOT emit that log. Pins the contract so a future refactor can't
  // silently make raw-response logging the default.
  it("T1 — emits raw-response warn when drafterDebugLogRawOnFailure=true AND validator fails", async () => {
    const state = baseState({
      settings: {
        noLLMMode: false,
        docBodyToLLM: true,
        drafterTokenBudgetPerHour: 10000,
        drafterDebugLogRawOnFailure: true,
      },
    });
    // Patch that produces unclosed XHTML when applied. Post-apply the body
    // is `<p>unclosed` + Sources footer — fails validateDraftBody.
    const malformedRaw = mockPatchOutput({
      patches: [{ op: "replace", find: "<p>current body</p>", with: "<p>unclosed" }],
    });
    const { ctx, logger } = buildCtx(state, {
      callClaude: vi.fn(async () => malformedRaw),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");

    const rawLogCalls = logger.warn.mock.calls.filter(
      (c) => typeof c[1] === "string" && c[1].includes("raw Claude response"),
    );
    expect(rawLogCalls).toHaveLength(1);
    const [meta] = rawLogCalls[0]!;
    // T1 log surfaces the post-apply body+footer string the validator
    // rejected (NOT the raw JSON from Claude). Length-based assertion: it
    // must reflect the post-apply length, not the original JSON length.
    expect(meta).toMatchObject({
      proposalId: PROPOSAL_ID,
      orgId: ORG_ID,
    });
    expect(typeof (meta as { rawLength: unknown }).rawLength).toBe("number");
    expect((meta as { rawLength: number }).rawLength).toBeGreaterThan(0);
    // Slice is bounded; for short input we may get the whole string.
    const typedMeta = meta as { slice: unknown; parserDetail: unknown };
    expect(typeof typedMeta.slice).toBe("string");
    // parserDetail must be the validator's actual error message (a string),
    // not a re-thrown stack or a stringified object. Downstream log
    // consumers grep on this field for failure patterns.
    expect(typeof typedMeta.parserDetail).toBe("string");
    expect(typedMeta.parserDetail).toMatch(/./);  // non-empty
  });

  it("T1 — does NOT emit raw-response warn when drafterDebugLogRawOnFailure=false (default)", async () => {
    const { ctx, logger } = buildCtx(baseState(), {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [{ op: "replace", find: "<p>current body</p>", with: "<p>unclosed" }],
        }),
      ),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");

    const rawLogCalls = logger.warn.mock.calls.filter(
      (c) => typeof c[1] === "string" && c[1].includes("raw Claude response"),
    );
    expect(rawLogCalls).toHaveLength(0);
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
      mockPatchOutput({
        patches: [{ op: "replace", find: "<p>current body</p>", with: "<p>new draft</p>" }],
      }),
    );
    const { ctx } = buildCtx(state, { callClaude });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    expect(callClaude).toHaveBeenCalledOnce();
  });
});

// ────────────────────────────────────────────────────────────────────
// Sources-footer behavior
// ────────────────────────────────────────────────────────────────────

describe("generateDocUpdateDraft — Win #31 sources audit handling", () => {
  // Win #31 contract:
  //   • The audit-only "Sources: events=[…], signals=[…]" footer is
  //     reconstructed from the JSON sources field for validation, but
  //     STRIPPED before persisting to draftBody — the line is redundant
  //     with the dedicated `draftEventIds[]` / `draftSignalIds[]` columns
  //     and was leaking into the customer-visible diff view.
  //   • Audit storage moves to the columns; the body stays clean.
  it("persists the patched body WITHOUT the Sources footer (audit moves to columns)", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>current body</p>", with: "<h2>Endpoints</h2><p>GET /items</p>" },
          ],
        }),
      ),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    const persisted = updateArgs.data.draftBody as string;
    expect(persisted).toMatch(/<h2>Endpoints<\/h2>/);
    // Footer must NOT be persisted to the body.
    expect(persisted).not.toMatch(/Sources: events=/);
    // Audit lives in the dedicated columns instead.
    expect(updateArgs.data.draftEventIds).toEqual(["evt-1"]);
    expect(updateArgs.data.draftSignalIds).toEqual(["sig-1"]);
  });

  it("regression guard: persisted draftBody is free of Sources footer on every successful patch run", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: vi.fn(async () =>
        mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>current body</p>", with: "<p>updated</p>" },
          ],
        }),
      ),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    const persisted = updateArgs.data.draftBody as string;
    expect(persisted).not.toMatch(/Sources: events=/);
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
      match: { ...baseState().match, score: 20 }, // below default 30
    });
    const fetchPageBody = vi.fn(async () => "<p>x</p>");
    const { ctx } = buildCtx(state, { fetchPageBody });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(fetchPageBody).not.toHaveBeenCalled();
  });

  // L2 — Claude IS called on macro-bearing bodies now (sentinel
  // preservation path replaces the abstain). The invariant updated:
  // Claude must NEVER receive the raw `<ac:*>` tag in the prompt;
  // it sees only the sentinel comment.
  it("never sends raw <ac:*> macros to Claude (L2 sanitizes to sentinels first)", async () => {
    // L2 path: bodyForLLM is the sentinel-sanitized body — the macro is
    // replaced with `<!--ANTATLAS-MACRO-0-->`. Patch rewrites the
    // surrounding prose, preserving the sentinel.
    const callClaude = vi.fn(async () =>
      mockPatchOutput({
        patches: [
          { op: "replace", find: "<p>x</p>", with: "<p>updated x</p>" },
        ],
      }),
    );
    const { ctx } = buildCtx(baseState(), {
      callClaude,
      fetchPageBody: vi.fn(async () => `<p>x</p><ac:macro/>`),
    });
    await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(callClaude).toHaveBeenCalledTimes(1);
    const userMessage = callClaude.mock.calls[0]![1] as string;
    // Trust invariant: sanitized body in the prompt — sentinel present,
    // raw `<ac:macro/>` absent.
    expect(userMessage).toContain("ANTATLAS-MACRO-0");
    expect(userMessage).not.toContain("<ac:macro");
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

// Win #16 — adaptive model routing integration. The orchestrator now passes
// a per-proposal model to ctx.callClaude based on `chooseDrafterRole`. These
// tests assert the model arg flows through (not the model strings themselves
// — those are exercised in proposalDrafterUtils.test.ts).
describe("generateDocUpdateDraft — Win #16 adaptive routing", () => {
  it("simple proposal (small body, non-breaking signal, strong match) routes to drafter-fast model", async () => {
    // Override the default state to make ALL safe-for-Haiku conditions hold:
    // small body (via short fetched content), non-breaking signal, strong score.
    const state = baseState({
      signals: [
        // "param_optional_added" is NOT in BREAKING_SPEC_CHANGES.
        { id: "sig-1", changeType: "param_optional_added", pointer: "GET /widgets?foo", before: null, after: { optional: "foo" } },
      ],
      match: { id: "match-1", status: "auto_linked", score: 90, repoId: "repo-1", specId: null },
    });
    const recordedCalls: { model: string | undefined }[] = [];
    const { ctx } = buildCtx(state, {
      // Fetched body is a few hundred bytes — well under 10KB.
      fetchPageBody: async () => "<p>tiny body</p>",
      callClaude: async (_s, _u, _mt, model) => {
        recordedCalls.push({ model });
        return mockPatchOutput({
          patches: [{ op: "replace", find: "<p>tiny body</p>", with: "<p>updated body</p>" }],
        });
      },
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    expect(recordedCalls).toHaveLength(1);
    // Default config: LLM_DRAFTER_FAST_MODEL = "claude-haiku-4-5-20251001"
    expect(recordedCalls[0]!.model).toBe("claude-haiku-4-5-20251001");
  });

  it("complex proposal (breaking signal) routes to drafter model (Sonnet)", async () => {
    // Default state already has a breaking signal (endpoint_removed) → Sonnet route.
    const state = baseState();
    const recordedCalls: { model: string | undefined }[] = [];
    const { ctx } = buildCtx(state, {
      callClaude: async (_s, _u, _mt, model) => {
        recordedCalls.push({ model });
        return mockPatchOutput();
      },
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]!.model).toBe("claude-sonnet-4-6");
  });

  it("records the actually-used model on DocUpdateProposal.draftModel (not policy default)", async () => {
    const state = baseState({
      signals: [
        { id: "sig-1", changeType: "param_optional_added", pointer: "GET /widgets?foo", before: null, after: { optional: "foo" } },
      ],
    });
    const { ctx, prismaMock } = buildCtx(state, {
      fetchPageBody: async () => "<p>tiny body</p>",
      callClaude: async () =>
        mockPatchOutput({
          patches: [{ op: "replace", find: "<p>tiny body</p>", with: "<p>updated body</p>" }],
        }),
    });

    await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    // Should reflect the Haiku model (route=drafter-fast), NOT the Sonnet default.
    expect(updateArgs.data.draftModel).toBe("claude-haiku-4-5-20251001");
  });
});

// Win #14 — JSON patch output integration tests
describe("generateDocUpdateDraft — Win #14 patch-output integration", () => {
  it("happy path: applies a replace patch and persists the patched body", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: async () =>
        mockPatchOutput({
          patches: [
            { op: "replace", find: "<p>current body</p>", with: "<p>after patch</p>" },
          ],
        }),
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    expect(updateArgs.data.draftBody).toMatch(/<p>after patch<\/p>/);
    // Win #31 — Sources footer is stripped before persist (audit in columns).
    expect(updateArgs.data.draftBody).not.toMatch(/Sources: events=/);
  });

  it("abstains with `patch-malformed` when Claude returns invalid JSON", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: async () => ({ text: "not json — this is free text", usage: {} }),
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("abstained");
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    expect(updateArgs.data.draftError).toBe("patch-malformed");
  });

  it("abstains with `patch-not-applied` when a patch.find is missing from the body", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: async () =>
        mockPatchOutput({
          patches: [{ op: "replace", find: "<p>NOT IN BODY</p>", with: "<p>x</p>" }],
        }),
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("abstained");
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    expect(updateArgs.data.draftError).toBe("patch-not-applied");
  });

  it("empty patches array = no-edit is a valid 'drafted' outcome", async () => {
    const state = baseState();
    const { ctx, prismaMock } = buildCtx(state, {
      callClaude: async () => mockPatchOutput({ patches: [] }),
    });

    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(result.outcome).toBe("drafted");
    const updateArgs = prismaMock.docUpdateProposal.update.mock.calls[0]![0];
    // Body stays as the fetched content; Win #31 — Sources footer stripped.
    expect(updateArgs.data.draftBody).toMatch(/<p>current body<\/p>/);
    expect(updateArgs.data.draftBody).not.toMatch(/Sources: events=/);
    // Audit lives in the columns.
    expect(updateArgs.data.draftEventIds).toEqual(["evt-1"]);
  });
});

// ────────────────────────────────────────────────────────────────────
// A1 — prompt-cache telemetry persisted to DrafterRunLog
// ────────────────────────────────────────────────────────────────────
//
// The orchestrator reads `usage.cacheReadInputTokens` and
// `usage.cacheCreationInputTokens` from the callClaude tuple and pipes
// them into every writeRunLog call (success + post-LLM abstain).
// Without these tests, swallowed-error semantics in writeRunLog would
// hide a regression silently — DrafterRunLog rows would land with
// null cache fields and the diagnostics endpoint's cacheHitRate would
// always report null.

describe("generateDocUpdateDraft — A1 prompt-cache telemetry", () => {
  it("persists cacheReadInputTokens + cacheCreationInputTokens from the call usage tuple on drafted runs", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      // Simulate a cache HIT: read=1188, creation=0 (subsequent call in TTL).
      callClaude: vi.fn(async () => mockPatchOutput({
        usage: {
          inputTokens: 800,
          outputTokens: 50,
          cacheReadInputTokens: 1188,
          cacheCreationInputTokens: 0,
        },
      })),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    expect(state.runLogs).toHaveLength(1);
    const logEntry = state.runLogs[0]!;
    expect(logEntry.cacheReadInputTokens).toBe(1188);
    expect(logEntry.cacheCreationInputTokens).toBe(0);
  });

  it("persists cacheCreationInputTokens on the cache-write call (first in 5-min TTL)", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      // Simulate a cache MISS / write: read=0, creation=1188 (first call).
      callClaude: vi.fn(async () => mockPatchOutput({
        usage: {
          inputTokens: 200,
          outputTokens: 50,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 1188,
        },
      })),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    expect(state.runLogs[0]!.cacheReadInputTokens).toBe(0);
    expect(state.runLogs[0]!.cacheCreationInputTokens).toBe(1188);
  });

  it("persists null cache fields when the call usage tuple omits them (legacy / Haiku path)", async () => {
    const state = baseState();
    const { ctx } = buildCtx(state, {
      // Empty usage — simulates a call site that doesn't report cache totals
      // (e.g. drafter-fast on Haiku, where the prompt is below the 2048
      // cache floor and Anthropic returns no cache_read/creation fields).
      callClaude: vi.fn(async () => mockPatchOutput({ usage: {} })),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("drafted");
    expect(state.runLogs[0]!.cacheReadInputTokens).toBeNull();
    expect(state.runLogs[0]!.cacheCreationInputTokens).toBeNull();
  });

  it("persists cache tokens on POST-LLM abstain paths (e.g. patch-malformed)", async () => {
    // A1 wires cacheRead/Creation through ALL 7 writeRunLog call sites
    // — drafted + 6 post-LLM abstain branches. The orchestrator captures
    // the cache tokens right after the Claude call returns and threads
    // them into every subsequent writeRunLog call uniformly. Without
    // this assertion, a refactor that drops the cache fields from one
    // abstain branch would deflate cacheHitRate in production
    // (abstained runs would silently underreport hits).
    //
    // Using `patch-malformed` as the canary because it's the easiest
    // abstain to trigger — return non-JSON from callClaude. All other
    // POST-LLM abstain branches share the same `cacheReadInputTokens:
    // runCacheReadInputTokens, cacheCreationInputTokens:
    // runCacheCreationInputTokens` lines, so this one test pins the wiring.
    const state = baseState();
    const { ctx } = buildCtx(state, {
      callClaude: vi.fn(async () => ({
        text: "not valid JSON",
        usage: {
          inputTokens: 800,
          outputTokens: 5,
          cacheReadInputTokens: 1188,
          cacheCreationInputTokens: 0,
        },
      })),
    });
    const result = await generateDocUpdateDraft(ctx, PROPOSAL_ID);
    expect(result.outcome).toBe("abstained");
    if (result.outcome === "abstained") {
      expect(result.reason).toBe("patch-malformed");
    }
    // The drafter row was still recorded (failure-with-telemetry pattern),
    // and cache tokens from the failed call were preserved.
    expect(state.runLogs).toHaveLength(1);
    expect(state.runLogs[0]!.outcome).toBe("abstained");
    expect(state.runLogs[0]!.abstainReason).toBe("patch-malformed");
    expect(state.runLogs[0]!.cacheReadInputTokens).toBe(1188);
    expect(state.runLogs[0]!.cacheCreationInputTokens).toBe(0);
  });
});

