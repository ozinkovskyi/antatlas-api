import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

// S1.3 — DocFreshnessStateTransition is the append-only audit log that lets
// the dashboard say "stale since N days ago" honestly. The model has no
// FK relations on triggerEventId/triggerSignalId by design — same pattern as
// DocFreshnessState.evidenceEventIds — so this smoke test validates:
//   1. column round-trip
//   2. the (orgId, docSourceId, transitionedAt DESC) ordering index works
//   3. fromState may be null (first-ever transition)
//   4. trigger pointers may be null (e.g. retention cleanup re-compute)

const prisma = new PrismaClient();
const RUN_ID = `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `tst-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;

  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}`,
      title: "Test Doc",
    },
  });
  docSourceId = ds.id;
});

afterAll(async () => {
  if (orgId) {
    await prisma.organization.delete({ where: { id: orgId } });
  }
  await prisma.$disconnect();
});

describe("DocFreshnessStateTransition (S1.3)", () => {
  it("round-trips columns including null fromState + null trigger pointers", async () => {
    const created = await prisma.docFreshnessStateTransition.create({
      data: {
        orgId,
        docSourceId,
        fromState: null,                                // first-ever transition
        toState: "drifting",
        triggerEventId: null,
        triggerSignalId: null,
      },
    });
    expect(created.id).toBeTruthy();
    expect(created.fromState).toBeNull();
    expect(created.toState).toBe("drifting");
    expect(created.transitionedAt).toBeInstanceOf(Date);
    expect(created.triggerEventId).toBeNull();
    expect(created.triggerSignalId).toBeNull();

    // Tidy after assertion so concurrent runs of this test don't pollute
    // each other (the org cascade in afterAll would also catch it).
    await prisma.docFreshnessStateTransition.delete({ where: { id: created.id } });
  });

  it("persists fromState + toState + trigger pointers when provided", async () => {
    const created = await prisma.docFreshnessStateTransition.create({
      data: {
        orgId,
        docSourceId,
        fromState: "drifting",
        toState: "stale",
        triggerEventId: "evt-some-id",
        triggerSignalId: "sig-some-id",
      },
    });
    expect(created.fromState).toBe("drifting");
    expect(created.toState).toBe("stale");
    expect(created.triggerEventId).toBe("evt-some-id");
    expect(created.triggerSignalId).toBe("sig-some-id");

    await prisma.docFreshnessStateTransition.delete({ where: { id: created.id } });
  });

  it("query by (orgId, docSourceId) ordered by transitionedAt DESC returns rows newest-first", async () => {
    const earlier = new Date("2026-04-01T00:00:00Z");
    const later = new Date("2026-05-01T00:00:00Z");
    const a = await prisma.docFreshnessStateTransition.create({
      data: { orgId, docSourceId, fromState: "fresh", toState: "drifting", transitionedAt: earlier },
    });
    const b = await prisma.docFreshnessStateTransition.create({
      data: { orgId, docSourceId, fromState: "drifting", toState: "stale", transitionedAt: later },
    });

    const rows = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "desc" },
    });
    expect(rows.map((r) => r.id)).toEqual([b.id, a.id]);
    expect(rows[0]!.toState).toBe("stale");

    await prisma.docFreshnessStateTransition.deleteMany({
      where: { id: { in: [a.id, b.id] } },
    });
  });

  it("cascades on org delete (defence: transitions are scoped to the org)", async () => {
    const localOrg = await prisma.organization.create({
      data: { name: `tst-cascade-${RUN_ID}`, createdByClerkUserId: `user-cascade-` + RUN_ID },
    });
    const localDs = await prisma.docSource.create({
      data: { orgId: localOrg.id, provider: "confluence", externalId: `ext-cascade-${RUN_ID}`, title: "Doc" },
    });
    const t = await prisma.docFreshnessStateTransition.create({
      data: { orgId: localOrg.id, docSourceId: localDs.id, fromState: null, toState: "drifting" },
    });

    await prisma.organization.delete({ where: { id: localOrg.id } });

    const survivors = await prisma.docFreshnessStateTransition.findMany({ where: { id: t.id } });
    expect(survivors).toEqual([]);
  });
});
