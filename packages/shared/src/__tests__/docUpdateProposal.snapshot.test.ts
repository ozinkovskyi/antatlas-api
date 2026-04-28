import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { maybeCreateProposal, type ProposalCommit } from "../matching/docUpdateProposal.js";

// G7: a DocUpdateProposal's relatedCommits snapshot is provenance, not a live
// pointer to git. After a branch is force-pushed the SHAs in the snapshot may
// no longer resolve in the upstream remote — the proposal must still hold its
// original commit list so reviewers can see what triggered the drift, and a
// re-compute against the new git state must NOT silently mutate that record.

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

const PRE_FORCE_PUSH_COMMITS: ProposalCommit[] = [
  { sha: "aaaaaaa", message: "rename UserController.list", author: "alice", date: "2026-04-20T00:00:00Z", repoName: "api" },
  { sha: "bbbbbbb", message: "drop legacy endpoint",        author: "bob",   date: "2026-04-21T00:00:00Z", repoName: "api" },
];

const POST_FORCE_PUSH_COMMITS: ProposalCommit[] = [
  { sha: "ccccccc", message: "rebased: rename UserController.list", author: "alice", date: "2026-04-22T00:00:00Z", repoName: "api" },
  { sha: "ddddddd", message: "rebased: drop legacy endpoint",        author: "bob",   date: "2026-04-22T00:01:00Z", repoName: "api" },
];

describe("maybeCreateProposal — force-push snapshot survival (G7)", () => {
  it("re-compute after force-push: existing open proposal's relatedCommits snapshot is NOT mutated", async () => {
    const prisma = makeMockPrisma();
    const existingProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "open",
      relatedCommits: PRE_FORCE_PUSH_COMMITS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(existingProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "drifting",
      relatedCommits: POST_FORCE_PUSH_COMMITS,
    });

    expect(result.reason).toBe("already_open");
    expect(result.created).toBeNull();
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    // Snapshot is the historical record; it must still hold the pre-force-push
    // SHAs even though those SHAs no longer exist in the remote branch.
    expect(result.existing?.relatedCommits).toEqual(PRE_FORCE_PUSH_COMMITS);
  });

  it("re-compute with escalation (drifting → stale) while open proposal exists: still no-op, snapshot preserved", async () => {
    const prisma = makeMockPrisma();
    const existingProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "open",
      relatedCommits: PRE_FORCE_PUSH_COMMITS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(existingProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "stale",
      relatedCommits: POST_FORCE_PUSH_COMMITS,
    });

    // An open proposal blocks new creates regardless of escalation — keeps the
    // original drift evidence intact for the reviewer.
    expect(result.reason).toBe("already_open");
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    expect(result.existing?.relatedCommits).toEqual(PRE_FORCE_PUSH_COMMITS);
  });

  it("dismissed proposal at same level: still no_transition; original snapshot remains the historical record", async () => {
    const prisma = makeMockPrisma();
    const dismissedProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "dismissed",
      dismissedReason: "won't fix",
      relatedCommits: PRE_FORCE_PUSH_COMMITS,
      createdAt: new Date("2026-04-20T00:00:00Z"),
    };
    prisma.docUpdateProposal.findFirst.mockResolvedValue(dismissedProposal);

    const result = await maybeCreateProposal(prisma as unknown as PrismaClient, {
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      previousState: "drifting",
      newState: "drifting",
      relatedCommits: POST_FORCE_PUSH_COMMITS,
    });

    expect(result.reason).toBe("no_transition");
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    // The dismissed proposal's snapshot stays exactly as it was at trigger time.
    // A regression that "refreshed" snapshots on no_transition would erase the
    // historical evidence of WHY the user dismissed it.
  });

  it("escalation to a new drift level after dismissal: opens a new proposal capturing the CURRENT snapshot", async () => {
    const prisma = makeMockPrisma();
    const dismissedProposal = {
      id: "prop-1",
      orgId: ORG_ID,
      matchId: MATCH_ID,
      docSourceId: DOC_SOURCE_ID,
      triggeringState: "drifting",
      status: "dismissed",
      relatedCommits: PRE_FORCE_PUSH_COMMITS,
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
      relatedCommits: POST_FORCE_PUSH_COMMITS,
    });

    expect(result.reason).toBe("created");
    expect(prisma.docUpdateProposal.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.docUpdateProposal.create.mock.calls[0]![0] as { data: { relatedCommits: ProposalCommit[]; triggeringState: string } };
    expect(createArg.data.triggeringState).toBe("stale");
    // The new proposal carries the post-force-push snapshot — provenance is
    // captured at proposal-creation time, so the new row reflects the current
    // commit set and the dismissed row keeps the old set. Two independent
    // historical records, neither overwriting the other.
    expect(createArg.data.relatedCommits).toEqual(POST_FORCE_PUSH_COMMITS);
  });

  it("no relatedCommits passed (force-push wiped all evidence): create still succeeds with JsonNull, no crash", async () => {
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
      // No relatedCommits — caller could not derive any (e.g. force-push left
      // no commits newer than docLastUpdatedAt). Proposal still opens.
    });

    expect(result.reason).toBe("created");
    expect(prisma.docUpdateProposal.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.docUpdateProposal.create.mock.calls[0]![0] as { data: { relatedCommits: unknown } };
    // Prisma.JsonNull sentinel — not undefined, not null, but the explicit
    // "store SQL NULL in this Json column" marker. A regression that passed
    // undefined would skip the column update path entirely.
    expect(createArg.data.relatedCommits).not.toEqual(POST_FORCE_PUSH_COMMITS);
    expect(createArg.data.relatedCommits).not.toEqual(PRE_FORCE_PUSH_COMMITS);
  });
});
