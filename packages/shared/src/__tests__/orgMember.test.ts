import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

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
    expect(m.role).toBe("member");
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

  it("cascades on org delete", async () => {
    const org = await makeOrg("cascade");
    const m = await prisma.organizationMember.create({
      data: { orgId: org.id, clerkUserId: `u-${RUN_ID}-cascade` },
    });
    await prisma.organization.delete({ where: { id: org.id } });
    createdOrgIds.splice(createdOrgIds.indexOf(org.id), 1);
    const found = await prisma.organizationMember.findUnique({
      where: { id: m.id },
    });
    expect(found).toBeNull();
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
      expect(owner?.role).toBe("owner");
    }
  });
});
