import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  reapStuckProposals,
  STUCK_APPLYING_PROPOSAL_AFTER_MS,
} from "../sync/reapStuckProposals.js";

// F3 (B4) — stuck-applying proposal reaper, real-Postgres tests.
//
// We assert:
//   • Rows older than the threshold AND status="applying" → reset to "open"
//     with applyError="stuck-applying-reaped" and applyingAt cleared.
//   • Rows newer than the threshold → untouched.
//   • Rows in terminal states (applied / dismissed / superseded) → never
//     touched even if their applyingAt is ancient. This is the trust-model
//     invariant: terminal means terminal.
//   • Returns the count of rows actually reset (idempotent on re-run).

const prisma = new PrismaClient();
const RUN_ID = `reap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let matchId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;
  const repo = await prisma.repository.create({
    data: {
      orgId,
      githubRepoId: BigInt(Date.now()),
      name: `r-${RUN_ID}`,
      fullName: `o/r-${RUN_ID}`,
    },
  });
  const ds = await prisma.docSource.create({
    data: { orgId, provider: "confluence", externalId: `ext-${RUN_ID}`, title: "Doc" },
  });
  docSourceId = ds.id;
  const m = await prisma.docCodeMatch.create({
    data: {
      orgId, docSourceId, repoId: repo.id,
      status: "auto_linked", docType: "service", score: 90,
    },
  });
  matchId = m.id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.docUpdateProposal.deleteMany({ where: { orgId } });
});

async function makeProposal(args: {
  status: "open" | "applying" | "applied" | "dismissed" | "superseded";
  applyingAt: Date | null;
}): Promise<string> {
  const row = await prisma.docUpdateProposal.create({
    data: {
      orgId, matchId, docSourceId,
      triggeringState: "stale",
      status: args.status,
      applyingAt: args.applyingAt,
    },
  });
  return row.id;
}

describe("reapStuckProposals (B4)", () => {
  it("returns reaped=0 when there are no stuck rows", async () => {
    const result = await reapStuckProposals(prisma);
    expect(result.reaped).toBe(0);
  });

  it("resets a stuck applying row to open with the sentinel error", async () => {
    const old = new Date(Date.now() - STUCK_APPLYING_PROPOSAL_AFTER_MS - 60_000);
    const id = await makeProposal({ status: "applying", applyingAt: old });

    const result = await reapStuckProposals(prisma);

    expect(result.reaped).toBe(1);
    const row = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("open");
    expect(row.applyingAt).toBeNull();
    expect(row.applyError).toBe("stuck-applying-reaped");
  });

  it("does NOT touch an applying row whose applyingAt is within the threshold", async () => {
    const recent = new Date(Date.now() - 60_000);  // 1 min ago, well under 10 min
    const id = await makeProposal({ status: "applying", applyingAt: recent });

    const result = await reapStuckProposals(prisma);

    expect(result.reaped).toBe(0);
    const row = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("applying");
    expect(row.applyingAt).toEqual(recent);
  });

  it("never touches terminal states (applied/dismissed/superseded), even if ancient", async () => {
    const ancient = new Date("2000-01-01T00:00:00Z");
    const appliedId = await makeProposal({ status: "applied", applyingAt: ancient });
    const dismissedId = await makeProposal({ status: "dismissed", applyingAt: ancient });
    const supersededId = await makeProposal({ status: "superseded", applyingAt: ancient });

    const result = await reapStuckProposals(prisma);

    expect(result.reaped).toBe(0);
    for (const id of [appliedId, dismissedId, supersededId]) {
      const row = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id } });
      // Status preserved
      expect(row.status).not.toBe("open");
      // applyError should NOT have been set
      expect(row.applyError).toBeNull();
    }
  });

  it("never touches rows in 'open' state (the steady state)", async () => {
    const id = await makeProposal({ status: "open", applyingAt: null });

    const result = await reapStuckProposals(prisma);

    expect(result.reaped).toBe(0);
    const row = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("open");
    expect(row.applyError).toBeNull();
  });

  it("is idempotent — running again finds nothing to do", async () => {
    const old = new Date(Date.now() - STUCK_APPLYING_PROPOSAL_AFTER_MS - 60_000);
    await makeProposal({ status: "applying", applyingAt: old });

    const first = await reapStuckProposals(prisma);
    expect(first.reaped).toBe(1);

    const second = await reapStuckProposals(prisma);
    expect(second.reaped).toBe(0);
  });

  it("accepts a custom stuckAfterMs override (useful for tests + tight thresholds)", async () => {
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    await makeProposal({ status: "applying", applyingAt: fiveMinAgo });

    // Default 10-min threshold → not stuck yet
    expect((await reapStuckProposals(prisma)).reaped).toBe(0);
    // 1-min threshold → now it's stuck
    expect((await reapStuckProposals(prisma, { stuckAfterMs: 60_000 })).reaped).toBe(1);
  });

  it("reaps multiple stranded rows in one sweep", async () => {
    const old = new Date(Date.now() - STUCK_APPLYING_PROPOSAL_AFTER_MS - 60_000);
    await makeProposal({ status: "applying", applyingAt: old });
    await makeProposal({ status: "applying", applyingAt: old });
    await makeProposal({ status: "applying", applyingAt: old });
    // And a fresh one that should NOT be reaped:
    await makeProposal({ status: "applying", applyingAt: new Date() });

    const result = await reapStuckProposals(prisma);
    expect(result.reaped).toBe(3);
  });
});
