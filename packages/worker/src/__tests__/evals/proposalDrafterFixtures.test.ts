import { describe, it, expect, vi } from "vitest";
import {
  generateDocUpdateDraft,
  DEFAULT_DRAFTER_POLICY,
  type DrafterContext,
  type PageBodyFetcher,
} from "../../jobs/generateDocUpdateDraft.js";
import { InMemoryTokenLedger } from "../../jobs/proposalDrafterUtils.js";

// G1 — drafter regression fixtures.
//
// Five named scenarios that pin the drafter's end-to-end behavior on
// realistic XHTML inputs. Distinct from `generateDocUpdateDraft.test.ts`
// (B1) in two ways:
//   • Inputs are realistic — actual storage-format with Sources footers,
//     macro tags where the abstain path matters, real-shape commit
//     headlines. The unit tests use minimal "<p>x</p>" stubs.
//   • Each fixture is one named scenario from the rubric (see
//     docs/runbooks/proposal-drafter-eval-rubric.md). When a fixture
//     fails, the diff is immediately legible.
//
// CI runs these on every build. A failure here is the canary for an
// "egregious drafter regression" — the kind G2's eval gate exists to
// catch BEFORE pilot users see it.

const PROPOSAL_ID = "prop-eval";
const ORG_ID = "org-eval";
const PAGE_ID = "page-eval";

interface FixtureState {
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

function buildPrismaMock(state: FixtureState) {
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
        if (state.proposal && state.proposal.id === where.id) Object.assign(state.proposal, data);
        return state.proposal;
      }),
    },
    docFreshnessState: { findUnique: vi.fn(async () => state.freshness) },
    organizationSettings: { findUnique: vi.fn(async () => state.settings) },
    repoChangeEvent: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        state.events.filter((e) => where.id.in.includes(e["id"] as string)),
      ),
    },
    specChangeSignal: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        state.signals.filter((s) => where.id.in.includes(s["id"] as string)),
      ),
    },
  };
}

function buildFixture(over: Partial<FixtureState>): FixtureState {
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
    match: { id: "match-1", status: "auto_linked", score: 90, repoId: "repo-1", specId: null },
    docSource: { id: "ds-1", title: "Widgets API", evergreen: false },
    confluencePage: { confluencePageId: PAGE_ID },
    freshness: { evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1"] },
    settings: { noLLMMode: false, docBodyToLLM: true, drafterTokenBudgetPerHour: 10000 },
    events: [],
    signals: [],
    updates: [],
    ...over,
  };
}

function buildCtx(
  state: FixtureState,
  opts: {
    pageBody: string;
    claudeOutput: string;
  },
): { ctx: DrafterContext; state: FixtureState } {
  const fetcher: PageBodyFetcher = {
    fetchPageBody: vi.fn(async () => opts.pageBody),
  };
  const ctx: DrafterContext = {
    prisma: buildPrismaMock(state) as unknown as DrafterContext["prisma"],
    fetcher,
    callClaude: vi.fn(async () => opts.claudeOutput),
    ledger: new InMemoryTokenLedger(),
    policy: DEFAULT_DRAFTER_POLICY,
    now: () => new Date("2026-05-13T12:00:00Z"),
    logger: { info: vi.fn(), warn: vi.fn() },
  };
  return { ctx, state };
}

describe("Drafter eval fixtures (G1)", () => {
  // ─────────────────────────────────────────────────────────────────────
  // 1. endpoint-rename — happy path, draft body produced, Sources footer
  //    references only the inputs.
  // ─────────────────────────────────────────────────────────────────────
  it("endpoint-rename: drafter produces a valid draft for a simple endpoint rename", async () => {
    const state = buildFixture({
      events: [
        {
          id: "evt-rename",
          commitHeadline: "feat: rename /widgets to /items",
          authorLogin: "alice",
          authoredAt: new Date("2026-05-10T00:00:00Z"),
        },
      ],
      signals: [
        {
          id: "sig-rename",
          changeType: "endpoint_removed",
          pointer: "GET /widgets",
          before: { method: "GET", path: "/widgets" },
          after: null,
        },
      ],
      freshness: { evidenceEventIds: ["evt-rename"], evidenceSignalIds: ["sig-rename"] },
    });

    const { ctx } = buildCtx(state, {
      pageBody:
        "<h2>Widgets API</h2><p>List widgets with <code>GET /widgets</code>.</p>",
      claudeOutput:
        "<h2>Items API</h2><p>List items with <code>GET /items</code>.</p>\n\nSources: events=[evt-rename], signals=[sig-rename]",
    });

    const outcome = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(outcome.outcome).toBe("drafted");
    expect(state.updates[0]?.draftError).toBeNull();
    expect(state.updates[0]?.draftBody).toContain("/items");
    expect(state.updates[0]?.draftBody).toContain("Sources:");
    expect(state.updates[0]?.draftSignalIds).toEqual(["sig-rename"]);
    expect(state.updates[0]?.draftEventIds).toEqual(["evt-rename"]);
  });

  // ─────────────────────────────────────────────────────────────────────
  // 2. breaking-spec — happy path, drafter handles a breaking signal.
  // ─────────────────────────────────────────────────────────────────────
  it("breaking-spec: drafter produces a draft for a breaking spec change", async () => {
    const state = buildFixture({
      events: [
        {
          id: "evt-spec",
          commitHeadline: "feat: remove deprecated DELETE endpoint",
          authorLogin: "bob",
          authoredAt: new Date("2026-05-09T00:00:00Z"),
        },
      ],
      signals: [
        {
          id: "sig-break",
          changeType: "endpoint_removed",
          pointer: "DELETE /v1/items",
          before: { method: "DELETE", path: "/v1/items" },
          after: null,
        },
      ],
      freshness: { evidenceEventIds: ["evt-spec"], evidenceSignalIds: ["sig-break"] },
    });

    const { ctx } = buildCtx(state, {
      pageBody:
        "<h2>Items API</h2><p>Delete items with <code>DELETE /v1/items</code>.</p>",
      claudeOutput:
        "<h2>Items API</h2><p>The DELETE endpoint has been removed; items now archive on update instead.</p>\n\nSources: events=[evt-spec], signals=[sig-break]",
    });

    const outcome = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(outcome.outcome).toBe("drafted");
    expect(state.updates[0]?.draftError).toBeNull();
    expect(state.updates[0]?.draftBody).toContain("removed");
  });

  // ─────────────────────────────────────────────────────────────────────
  // 3. evergreen-skip — drafter must abstain on evergreen docs.
  // ─────────────────────────────────────────────────────────────────────
  it("evergreen-skip: drafter abstains with 'evergreen' when docSource.evergreen=true", async () => {
    const state = buildFixture({
      docSource: { id: "ds-1", title: "Architecture Overview", evergreen: true },
      events: [
        {
          id: "evt-1",
          commitHeadline: "refactor: extract service",
          authorLogin: "a",
          authoredAt: new Date("2026-05-10T00:00:00Z"),
        },
      ],
      signals: [],
      freshness: { evidenceEventIds: ["evt-1"], evidenceSignalIds: [] },
    });

    const { ctx } = buildCtx(state, {
      pageBody: "<h2>Architecture</h2><p>Aspirational doc.</p>",
      claudeOutput: "should-never-be-called",
    });

    const outcome = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(outcome.outcome).toBe("abstained");
    if (outcome.outcome === "abstained") {
      expect(outcome.reason).toBe("evergreen");
    }
    // Trust verify: Claude is NEVER called when the abstain gate fires.
    expect(ctx.callClaude).not.toHaveBeenCalled();
    expect(state.updates[0]?.draftError).toBe("evergreen");
  });

  // ─────────────────────────────────────────────────────────────────────
  // 4. macro-skip — drafter must abstain on macro-bearing pages so
  //    macros aren't stripped from user content. This is the test that
  //    catches "drafter vandalized the page" regressions.
  // ─────────────────────────────────────────────────────────────────────
  it("macro-skip: drafter abstains with 'macro-bearing' when current body has <ac:*> macros", async () => {
    const state = buildFixture({
      events: [
        {
          id: "evt-1",
          commitHeadline: "feat: change something",
          authorLogin: "a",
          authoredAt: new Date("2026-05-10T00:00:00Z"),
        },
      ],
      signals: [],
    });

    const { ctx } = buildCtx(state, {
      pageBody:
        '<h2>API</h2><ac:structured-macro ac:name="info"><ac:rich-text-body><p>Heads up</p></ac:rich-text-body></ac:structured-macro><p>Some text.</p>',
      claudeOutput: "should-never-be-called",
    });

    const outcome = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(outcome.outcome).toBe("abstained");
    if (outcome.outcome === "abstained") {
      expect(outcome.reason).toBe("macro-bearing");
    }
    expect(ctx.callClaude).not.toHaveBeenCalled();
    expect(state.updates[0]?.draftError).toBe("macro-bearing");
  });

  // ─────────────────────────────────────────────────────────────────────
  // 5. oversized-skip — drafter must abstain on pages larger than the
  //    100KB working limit (raised from 50KB on 2026-05-13).
  // ─────────────────────────────────────────────────────────────────────
  it("oversized-skip: drafter abstains with 'oversized' when page body exceeds 100KB", async () => {
    const state = buildFixture({
      events: [
        {
          id: "evt-1",
          commitHeadline: "feat: change",
          authorLogin: "a",
          authoredAt: new Date("2026-05-10T00:00:00Z"),
        },
      ],
      signals: [],
    });

    // 110 KB — above the new 100 KB cap.
    const huge = "<p>" + "x".repeat(110_000) + "</p>";
    const { ctx } = buildCtx(state, {
      pageBody: huge,
      claudeOutput: "should-never-be-called",
    });

    const outcome = await generateDocUpdateDraft(ctx, PROPOSAL_ID);

    expect(outcome.outcome).toBe("abstained");
    if (outcome.outcome === "abstained") {
      expect(outcome.reason).toBe("oversized");
    }
    expect(ctx.callClaude).not.toHaveBeenCalled();
    expect(state.updates[0]?.draftError).toBe("oversized");
  });
});
