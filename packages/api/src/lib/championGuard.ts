import type { OrgMemberRole } from "@antatlas/shared";
import { prisma } from "./prisma.js";

// Phase 4 / ADR-002 — Champion enforceable check.
//
// Rules:
// - Owner can approve anything (always wins).
// - If the doc's service has NO Champion → graceful degradation: any
//   Approver+ may approve. This lets customers roll out Champions
//   incrementally without locking the entire approval flow on day 1.
// - If the doc's service HAS one or more Champions → only those
//   Champion clerkUserIds (or Owner) may approve.
// - If the proposal's match has no serviceId at all (matches against a
//   pure repo without a service node) → fall through to Approver+ rule.
//
// Returns a discriminated result so the caller can build an informative
// 403 body with the list of permitted users.

export type ChampionGuardResult =
  | { allowed: true }
  | { allowed: false; reason: "NOT_CHAMPION_OF_SERVICE"; championUserIds: string[] };

export async function canApproveForService(args: {
  orgId: string;
  userId: string | null;
  role: OrgMemberRole;
  serviceName: string | null | undefined;
}): Promise<ChampionGuardResult> {
  // Owner override — always allowed regardless of service ownership.
  if (args.role === "Owner") return { allowed: true };

  // No service attached to the match → no Champion gate. Approver+
  // already passed via requireRole, so allow.
  if (!args.serviceName) return { allowed: true };

  const champions = await prisma.champion.findMany({
    where: { orgId: args.orgId, serviceName: args.serviceName },
    select: { clerkUserId: true },
  });

  // Graceful degradation: no Champion assigned → any Approver+ may
  // approve. Customers can introduce Champions service-by-service.
  if (champions.length === 0) return { allowed: true };

  const championIds = champions.map((c) => c.clerkUserId);
  if (args.userId && championIds.includes(args.userId)) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: "NOT_CHAMPION_OF_SERVICE",
    championUserIds: championIds,
  };
}
