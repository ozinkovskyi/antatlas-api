import { vi, describe, it, expect, beforeEach } from "vitest";

// Direct unit tests for `resolveOrg` — the canonical multi-org resolver
// that's also called by the `orgContext` middleware. Route-level tests
// exercise this through HTTP, but the helper deserves a focused contract:
// the lookup precedence (clerkOrgId-first) and the hard NO-silent-fallback
// guarantee are easier to read and harder to break here.

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findUnique: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

import type { FastifyRequest } from "fastify";
import { resolveOrg } from "../../middleware/orgContext.js";

function makeRequest(input: { userId: string; clerkOrgId?: string | null }): FastifyRequest {
  return input as unknown as FastifyRequest;
}

const ORG_A = {
  id: "org-A",
  name: "Acme",
  clerkOrgId: null,
  createdByClerkUserId: "user-1",
  createdAt: new Date(),
  updatedAt: new Date(),
};
const ORG_B = {
  id: "org-B",
  name: "Beta",
  clerkOrgId: "clerk_org_B",
  createdByClerkUserId: "user-1",
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("resolveOrg", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("clerkOrgId path: looks up by unique clerkOrgId and returns the matching org", async () => {
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);

    const org = await resolveOrg(makeRequest({ userId: "user-1", clerkOrgId: "clerk_org_B" }));

    expect(org).toEqual(ORG_B);
    expect(mockPrisma.organization.findUnique).toHaveBeenCalledWith({
      where: { clerkOrgId: "clerk_org_B" },
    });
    // Hard guarantee — the legacy fallback was NOT consulted. This is the
    // bug we're guarding: a multi-org user must never get the wrong org's
    // data even when both lookups would succeed.
    expect(mockPrisma.organization.findFirst).not.toHaveBeenCalled();
  });

  it("clerkOrgId path with NO local mapping: returns null and does NOT fall through to findFirst", async () => {
    // User just switched to a Clerk org we don't have a local Organization
    // for. Previously this would have leaked the user's "first org" via the
    // legacy fallback — now it must be a clean miss.
    mockPrisma.organization.findUnique.mockResolvedValue(null);

    const org = await resolveOrg(
      makeRequest({ userId: "user-1", clerkOrgId: "clerk_org_unmapped" }),
    );

    expect(org).toBeNull();
    expect(mockPrisma.organization.findUnique).toHaveBeenCalledTimes(1);
    expect(mockPrisma.organization.findFirst).not.toHaveBeenCalled();
  });

  it("legacy path (no clerkOrgId — personal Clerk context): falls back to findFirst by createdByClerkUserId", async () => {
    // Single-tenant / personal accounts: Clerk's `auth.orgId` is null, so we
    // resolve "first org owned by this user". Backwards-compat for the
    // pre-multi-org behaviour — must keep working.
    mockPrisma.organization.findFirst.mockResolvedValue(ORG_A);

    const org = await resolveOrg(makeRequest({ userId: "user-1", clerkOrgId: null }));

    expect(org).toEqual(ORG_A);
    expect(mockPrisma.organization.findFirst).toHaveBeenCalledWith({
      where: { createdByClerkUserId: "user-1" },
    });
    expect(mockPrisma.organization.findUnique).not.toHaveBeenCalled();
  });

  it("legacy path with no org owned by user: returns null", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const org = await resolveOrg(makeRequest({ userId: "user-onboarding", clerkOrgId: null }));

    expect(org).toBeNull();
    expect(mockPrisma.organization.findFirst).toHaveBeenCalledTimes(1);
  });

  it("treats `clerkOrgId: undefined` the same as null (legacy path) — defends the type union", async () => {
    // The Fastify augmentation types clerkOrgId as `string | null` but a
    // request that never went through `authPlugin` (e.g. an older test
    // harness path) could leave it undefined. The branching must be
    // falsey-tolerant, not strictly `=== null`.
    mockPrisma.organization.findFirst.mockResolvedValue(ORG_A);

    const org = await resolveOrg(makeRequest({ userId: "user-1" })); // clerkOrgId omitted

    expect(org).toEqual(ORG_A);
    expect(mockPrisma.organization.findFirst).toHaveBeenCalled();
    expect(mockPrisma.organization.findUnique).not.toHaveBeenCalled();
  });
});
