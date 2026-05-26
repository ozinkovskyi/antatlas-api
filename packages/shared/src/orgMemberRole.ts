import { z } from "zod";

// Tier A only writes two role values: "owner" (creator backfill) and
// "member" (Clerk webhook upsert). Tier B will migrate this column to a
// Postgres enum; if junk values land here in the meantime, the enum
// migration fails on the cast. Enforce at write time so Tier B is safe.
//
// Centralised here so every write site (webhook in A2, future invite
// route in Tier B) parses through the same guard rather than duplicating
// string literals.
export const ORG_MEMBER_ROLES = ["owner", "member"] as const;
export type OrgMemberRole = (typeof ORG_MEMBER_ROLES)[number];

export const OrgMemberRoleSchema = z.enum(ORG_MEMBER_ROLES);

export function assertOrgMemberRole(value: unknown): OrgMemberRole {
  return OrgMemberRoleSchema.parse(value);
}
