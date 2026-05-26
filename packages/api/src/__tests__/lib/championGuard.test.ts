import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  champion: { findMany: vi.fn() },
}));

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));

import { canApproveForService } from "../../lib/championGuard.js";

describe("canApproveForService — Phase 4 enforceable Champions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("Owner is always allowed (overrides all Champion rules)", async () => {
    // Even though Champions exist for this service, Owner overrides.
    mockPrisma.champion.findMany.mockResolvedValue([
      { clerkUserId: "user_bob" },
    ]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_owner",
      role: "Owner",
      serviceName: "billing",
    });
    expect(result.allowed).toBe(true);
    // Owner short-circuits — no DB call.
    expect(mockPrisma.champion.findMany).not.toHaveBeenCalled();
  });

  it("no serviceName → Approver allowed (proposal not tied to a service)", async () => {
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_alice",
      role: "Approver",
      serviceName: null,
    });
    expect(result.allowed).toBe(true);
    expect(mockPrisma.champion.findMany).not.toHaveBeenCalled();
  });

  it("service has NO Champion → graceful degradation, Approver allowed", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_alice",
      role: "Approver",
      serviceName: "billing",
    });
    expect(result.allowed).toBe(true);
  });

  it("service has Champion, caller IS the Champion → allowed", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([
      { clerkUserId: "user_alice" },
    ]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_alice",
      role: "Approver",
      serviceName: "billing",
    });
    expect(result.allowed).toBe(true);
  });

  it("service has Champion, caller is NOT the Champion → 403 with championUserIds", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([
      { clerkUserId: "user_bob" },
      { clerkUserId: "user_carol" },
    ]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_alice",
      role: "Approver",
      serviceName: "billing",
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toBe("NOT_CHAMPION_OF_SERVICE");
      expect(result.championUserIds).toEqual(["user_bob", "user_carol"]);
    }
  });

  it("multiple Champions on same service — any matching one is allowed", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([
      { clerkUserId: "user_a" },
      { clerkUserId: "user_b" },
    ]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_b",
      role: "Approver",
      serviceName: "auth",
    });
    expect(result.allowed).toBe(true);
  });

  it("Viewer should never reach this path (gated upstream by requireRole), but is rejected as defense-in-depth", async () => {
    // Note: this function is called AFTER requireRole("Approver") passes,
    // so a Viewer never gets here in practice. But if upstream gating
    // breaks, this guard is the second line of defense.
    mockPrisma.champion.findMany.mockResolvedValue([
      { clerkUserId: "user_bob" },
    ]);
    const result = await canApproveForService({
      orgId: "org-1",
      userId: "user_alice",
      role: "Viewer",
      serviceName: "billing",
    });
    // Falls into the non-Champion path → 403. Viewer NOT auto-allowed.
    expect(result.allowed).toBe(false);
  });
});
