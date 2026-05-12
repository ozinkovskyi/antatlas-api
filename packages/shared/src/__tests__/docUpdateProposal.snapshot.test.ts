import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { maybeCreateProposal } from "../matching/docUpdateProposal.js";

// G7 (S1.2 rewrite): a DocUpdateProposal's relatedEventIds list is provenance,
// not a live pointer. It's captured at proposal-creation time and must not be
// mutated by later re-computes. Pre-S1.2 this was a JSON snapshot of commit
// records; the contract is the same with pointer arrays — the stored field is
// historical, never refreshed.

type MockPrisma = {
  docUpdateProposal: {
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  docCodeMatch: {
    findUnique: ReturnType<typeof vi.fn>;
  };
};

function makeMockPrisma(matchStatus: string = "auto_linked"): MockPrisma {
  return {
    docUpdateProposal: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    docCodeMatch: {
      // Default to a trusted match so the existing G7 snapshot tests still
      // pass through the B5.2 trust gate. Tests that need an untrusted match
      // pass an explicit status.
      findUnique: vi.fn().mockResolvedValue({ status: matchStatus }),
    },
  };
}

const ORG_ID = "org-1";
const MATCH_ID = "match-1";
const DOC_SOURCE_ID = "ds-1";

// Two distinct event-ID sets — the "before" set was captured when the proposal
// originally opened; the "after" set is what a later re-compute would pass in.
const PRE_EVENT_IDS = ["evt-aaa", "evt-bbb"];
const POST_EVENT_IDS = ["evt-ccc", "evt-ddd"];

describe("maybeCreateProposal — provenance survival (G7, S1.2 rewrite)", () => {
  it("open proposal: re-compute does NOT mutate relatedEventIds", async () => {
    const prisma = makeMockPrisma();
    const existingProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "open",
      relatedEventIds: PRE_EVENT_IDS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(existingProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "drifting",
      relatedEventIds: POST_EVENT_IDS,
    });

    expect(result.reason).toBe("already_open");
    expect(result.created).toBeNull();
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    // The proposal's stored pointers must remain the historical record.
    expect(result.existing?.relatedEventIds).toEqual(PRE_EVENT_IDS);
  });

  it("escalation while open proposal exists: still no-op, pointers preserved", async () => {
    const prisma = makeMockPrisma();
    const existingProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "open",
      relatedEventIds: PRE_EVENT_IDS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(existingProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "stale",
      relatedEventIds: POST_EVENT_IDS,
    });

    expect(result.reason).toBe("already_open");
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    expect(result.existing?.relatedEventIds).toEqual(PRE_EVENT_IDS);
  });

  it("dismissed proposal at same level: no_transition; original pointers untouched", async () => {
    const prisma = makeMockPrisma();
    const dismissedProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "dismissed",
      dismissedReason: "won't fix",
      relatedEventIds: PRE_EVENT_IDS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(dismissedProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "drifting",
      relatedEventIds: POST_EVENT_IDS,
    });

    expect(result.reason).toBe("no_transition");
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    // A regression that "refreshed" pointers on no_transition would erase
    // the historical evidence of WHY the user dismissed it.
  });

  it("escalation after dismissal: opens a new proposal capturing the CURRENT pointers", async () => {
    const prisma = makeMockPrisma();
    const dismissedProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "dismissed",
      relatedEventIds: PRE_EVENT_IDS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(dismissedProposal);
    prisma.docUpdateProposal.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "prop-2",
      ...data,
    }));

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "stale",
      relatedEventIds: POST_EVENT_IDS,
    });

    expect(result.reason).toBe("created");
    expect(prisma.docUpdateProposal.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.docUpdateProposal.create.mock.calls[0]![0] as {
      data: { relatedEventIds: string[]; triggeringState: string };
    };
    expect(createArg.data.triggeringState).toBe("stale");
    // New proposal carries the post-event pointers; the dismissed row keeps
    // its original PRE set. Two independent historical records.
    expect(createArg.data.relatedEventIds).toEqual(POST_EVENT_IDS);
  });

  it("no relatedEventIds passed: create still succeeds with empty array, no crash", async () => {
    const prisma = makeMockPrisma();
    prisma.docUpdateProposal.findFirst.mockResolvedValue(null);
    prisma.docUpdateProposal.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "prop-1",
      ...data,
    }));

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "fresh",
      newState: "drifting",
      // No relatedEventIds — spec-only drift, or evidence list is empty.
    });

    expect(result.reason).toBe("created");
    expect(prisma.docUpdateProposal.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.docUpdateProposal.create.mock.calls[0]![0] as {
      data: { relatedEventIds: unknown };
    };
    // Empty array (the column @default) — not undefined, not null. A regression
    // that passed undefined would skip the column entirely and fall back to
    // the DB default; we still want the writer to be explicit.
    expect(createArg.data.relatedEventIds).toEqual([]);
  });
});
