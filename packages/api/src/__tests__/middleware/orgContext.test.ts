import { vi, describe, it, expect, beforeEach } from "vitest";

// A3 — `resolveOrgFull` and `resolveOrg` are backed by `OrganizationMember`
// (A1) via a Prisma relation filter on `Organization.members.some`.
// The four cases the route layer cares about:
//   - active member resolves
//   - deactivated → none (no leak via createdBy fallback)
//   - multi-org without header → ambiguous (400 in orgContext)
//   - existence-disclosure guard (Clerk-org header matches an org we have
//     but the user isn't a member → none, indistinguishable from "no org")

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

import type { FastifyRequest } from "fastify";
import {
  resolveOrg,
  resolveOrgFull,
} from "../../middleware/orgContext.js";

function makeRequest(input: { userId: string; clerkOrgId?: string | null }): FastifyRequest {
  return input as unknown as FastifyRequest;
}

const ORG_A = {
  id: "org-A",
  name: "Acme",
  clerkOrgId: "clerk_org_A",
  createdByClerkUserId: "user-1",
  createdAt: new Date(),
  updatedAt: new Date(),
};
const ORG_B = {
  id: "org-B",
  name: "Beta",
  clerkOrgId: "clerk_org_B",
  createdByClerkUserId: "user-2",
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("resolveOrgFull (A3 membership-backed)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("clerkOrgId + active membership → ok", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(ORG_A);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-1", clerkOrgId: "clerk_org_A" }),
    );

    expect(result).toEqual({ status: "ok", org: ORG_A });
    expect(mockPrisma.organization.findFirst).toHaveBeenCalledWith({
      where: {
        clerkOrgId: "clerk_org_A",
        members: { some: { clerkUserId: "user-1", deactivatedAt: null } },
      },
    });
  });

  it("clerkOrgId + DEACTIVATED or missing membership → none (relation filter excludes)", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-removed", clerkOrgId: "clerk_org_A" }),
    );

    expect(result).toEqual({ status: "none" });
    // The findMany path (which lists all of the user's orgs) must NOT
    // run when a clerkOrgId is present — a deactivated user with a stale
    // Clerk session must hit a clean miss for THIS org, not be silently
    // resolved to a different one.
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
  });

  it("clerkOrgId points at an org with no matching member → none", async () => {
    // Same as the deactivated case from the resolver's POV: the relation
    // filter excludes the row.
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-1", clerkOrgId: "clerk_org_unmapped" }),
    );

    expect(result).toEqual({ status: "none" });
  });

  it("no clerkOrgId, exactly ONE active membership → ok", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([ORG_A]);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-1", clerkOrgId: null }),
    );

    expect(result).toEqual({ status: "ok", org: ORG_A });
    expect(mockPrisma.organization.findMany).toHaveBeenCalledWith({
      where: {
        members: { some: { clerkUserId: "user-1", deactivatedAt: null } },
      },
      take: 2,
    });
  });

  it("no clerkOrgId, MULTIPLE active memberships → ambiguous", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([ORG_A, ORG_B]);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-1", clerkOrgId: null }),
    );

    expect(result.status).toBe("ambiguous");
  });

  it("no clerkOrgId, ZERO active memberships → none", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([]);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-onboarding", clerkOrgId: null }),
    );

    expect(result).toEqual({ status: "none" });
  });

  it("treats clerkOrgId: undefined the same as null (defends the type union)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([ORG_A]);

    const result = await resolveOrgFull(
      makeRequest({ userId: "user-1" }), // clerkOrgId omitted
    );

    expect(result).toEqual({ status: "ok", org: ORG_A });
    expect(mockPrisma.organization.findFirst).not.toHaveBeenCalled();
  });
});

describe("resolveOrg (soft-miss wrapper)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns org on ok", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([ORG_A]);
    expect(await resolveOrg(makeRequest({ userId: "user-1" }))).toEqual(ORG_A);
  });

  it("returns null on none", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([]);
    expect(await resolveOrg(makeRequest({ userId: "u" }))).toBeNull();
  });

  it("returns null on ambiguous (status endpoints don't need to distinguish)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([ORG_A, ORG_B]);
    expect(await resolveOrg(makeRequest({ userId: "u" }))).toBeNull();
  });
});
