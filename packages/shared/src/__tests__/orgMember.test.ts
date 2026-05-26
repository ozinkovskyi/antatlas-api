import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  ORG_MEMBER_ROLES,
  OrgMemberRoleSchema,
  assertOrgMemberRole,
} from "../orgMemberRole.js";

const prisma = new PrismaClient();
const RUN_ID = `om-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const createdOrgIds: string[] = [];

afterAll(async () => {
  for (const id of createdOrgIds) {
    await prisma.organization
      .delete({ where: { id } })
      .catch(() => undefined);
  }
  await prisma.$disconnect();
});

async function makeOrg(suffix: string) {
  const org = await prisma.organization.create({
    data: {
      name: `${RUN_ID}-${suffix}`,
      createdByClerkUserId: `creator-${RUN_ID}-${suffix}`,
    },
  });
  createdOrgIds.push(org.id);
  return org;
}

describe("OrganizationMember", () => {
  it("inserts a row with default role='member' and joinedAt", async () => {
    const org = await makeOrg("default");
    const m = await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: `u-${RUN_ID}-a` },
    });
    expect(m.role).toBe("Viewer");
    expect(m.joinedAt).toBeInstanceOf(Date);
    expect(m.deactivatedAt).toBeNull();
  });

  it("rejects duplicate (orgId, clerkUserId) via unique constraint", async () => {
    const org = await makeOrg("dup");
    const clerkUserId = `u-${RUN_ID}-dup`;
    await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId },
    });
    await expect(
      prisma.organizationMember.create({ data: { orgId: org.id, clerkUserId } }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it("allows the same clerkUserId in a different org (multi-org user)", async () => {
    const orgA = await makeOrg("multiA");
    const orgB = await makeOrg("multiB");
    const clerkUserId = `u-${RUN_ID}-multi`;
    const a = await prisma.organizationMember.create({
      data: { orgId: orgA.id, clerkUserId },
    });
    const b = await prisma.organizationMember.create({
      data: { orgId: orgB.id, clerkUserId },
    });
    expect(a.id).not.toBe(b.id);
  });

  it("supports soft-delete via deactivatedAt", async () => {
    const org = await makeOrg("soft");
    const m = await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: `u-${RUN_ID}-soft` },
    });
    const now = new Date();
    const updated = await prisma.organizationMember.update({
      where: { id: m.id },
      data: { deactivatedAt: now },
    });
    expect(updated.deactivatedAt).toEqual(now);
  });

  it("B8 — Champion FK rejects an orphan create and cascades on member hard-delete", async () => {
    const org = await makeOrg("champion-fk");
    const userId = `u-${RUN_ID}-fk`;

    // 1) Orphan: no member row → Champion create must fail with FK violation.
    await expect(
      prisma.champion.create({
        data: {
          orgId: org.id,
          clerkUserId: userId,
          displayName: "Orphan",
          serviceName: `svc-${RUN_ID}-orphan`,
        },
      }),
    ).rejects.toThrow(/Foreign key/i);

    // 2) Create member then Champion → succeeds.
    await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: userId },
    });
    const champion = await prisma.champion.create({
      data: {
        orgId: org.id,
        clerkUserId: userId,
        displayName: "Owner",
        serviceName: `svc-${RUN_ID}-ok`,
      },
    });

    // 3) Hard-delete the member → Champion cascade-deletes.
    await prisma.organizationMember.deleteMany({
      where: { orgId: org.id, clerkUserId: userId },
    });
    const survivor = await prisma.champion.findUnique({ where: { id: champion.id } });
    expect(survivor).toBeNull();
  });

  it("cascades on org delete (row is physically removed, not SetNull'd)", async () => {
    const org = await makeOrg("cascade");
    const m = await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: `u-${RUN_ID}-cascade` },
    });
    await prisma.organization.delete({ where: { id: org.id } });
    createdOrgIds.splice(createdOrgIds.indexOf(org.id), 1);

    // Raw count, not findUnique — `findUnique` would also resolve to null
    // on a SetNull FK with a removed parent. The row must be gone.
    const [{ count }] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*)::bigint AS count FROM organization_members WHERE id = $1`,
      m.id,
    );
    expect(Number(count)).toBe(0);
  });

  it("bumps updatedAt on row mutation", async () => {
    const org = await makeOrg("updated");
    const m = await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: `u-${RUN_ID}-updated` },
    });
    const initialUpdatedAt = m.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const after = await prisma.organizationMember.update({
      where: { id: m.id },
      data: { deactivatedAt: new Date() },
    });
    expect(after.updatedAt.getTime()).toBeGreaterThan(
      initialUpdatedAt.getTime(),
    );
  });

  describe("role guard", () => {
    it("accepts the documented role values", () => {
      for (const role of ORG_MEMBER_ROLES) {
        expect(OrgMemberRoleSchema.parse(role)).toBe(role);
      }
    });

    it("rejects anything else (so the Tier B enum migration stays safe)", () => {
      expect(() => assertOrgMemberRole("admin")).toThrow();
      expect(() => assertOrgMemberRole("viewer")).toThrow();
      expect(() => assertOrgMemberRole("")).toThrow();
      expect(() => assertOrgMemberRole(null)).toThrow();
    });
  });

  it("creator backfill populated an owner row for every pre-existing org", async () => {
    // The migration backfills owners only for orgs that existed at apply
    // time. Anchor the assertion to orgs older than this test run so new
    // fixture orgs (which legitimately have no owner row) don't pollute it.
    const cutoff = new Date(Date.now() - 60_000);
    const preExisting = await prisma.organization.findMany({
      where: { createdAt: { lt: cutoff } },
      select: { id: true, createdByClerkUserId: true },
    });
    expect(preExisting.length).toBeGreaterThan(0);
    for (const org of preExisting) {
      const owner = await prisma.organizationMember.findUnique({
        where: {
          orgId_clerkUserId: {
            orgId: org.id,
            clerkUserId: org.createdByClerkUserId,
          },
        },
      });
      expect(owner, `org ${org.id} missing creator backfill row`).not.toBeNull();
      expect(owner?.role).toBe("Owner");
    }
  });
});
