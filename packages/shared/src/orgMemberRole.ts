import { z } from "zod";

// B9 / ADR-002 — three-tier role hierarchy. Backend enum mirrors the
// Postgres `OrgMemberRole` enum so writes are validated identically at
// both layers. Hierarchy: `Owner ⊃ Approver ⊃ Viewer`.
//
// Champion is NOT a 4th role — it's per-service ownership metadata,
// orthogonal to this enum (see schema.prisma Champion model + ADR-002).
//
// Centralised here so every write site (clerkWebhook, orgs.ts creator
// flow, Tier B invite endpoint) parses through the same guard.
export const ORG_MEMBER_ROLES = ["Owner", "Approver", "Viewer"] as const;
export type OrgMemberRole = (typeof ORG_MEMBER_ROLES)[number];

export const OrgMemberRoleSchema = z.enum(ORG_MEMBER_ROLES);

export function assertOrgMemberRole(value: unknown): OrgMemberRole {
  return OrgMemberRoleSchema.parse(value);
}

// B10 — hierarchy helper used by `requireRole` middleware. Returns true
// if `actual` is the same as `required` OR strictly higher in the
// hierarchy. Owner satisfies any requirement; Viewer satisfies only
// "Viewer" requirements.
const ROLE_RANK: Record<OrgMemberRole, number> = {
  Owner: 3,
  Approver: 2,
  Viewer: 1,
};

export function roleSatisfies(actual: OrgMemberRole, required: OrgMemberRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
