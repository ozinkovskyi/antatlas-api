# ADR-002: Three-tier role model + orthogonal Champion role

**Status:** Accepted
**Date:** 2026-05-26
**Decision driver:** Pilot customer at 16+ team size requires real RBAC before security review will pass.

---

## Context

Tier A shipped with `OrganizationMember.role` as a free-text String column accepting two values: `"owner"` (creator backfill) and `"member"` (everyone else). No enforcement — every member could approve, every member could change settings.

Pilot customer at 16+ team size cannot accept this: mixed seniority (juniors approving production runbooks), compliance officer demanding documented role policy, EM/IC distinction is operationally real.

Several role-model shapes were considered. This ADR records the choice.

---

## Decision

### Three roles in a strict hierarchy

```
Owner  ⊃  Approver  ⊃  Viewer
```

Higher roles inherit all lower-role permissions. Concrete permission matrix:

| Action | Viewer | Approver | Owner |
|--------|--------|----------|-------|
| Read dashboard, repos, freshness, proposals | ✅ | ✅ | ✅ |
| Read audit log | ✅ | ✅ | ✅ |
| Approve / dismiss / retry-draft proposals | ❌ | ✅ | ✅ |
| Trigger sync (org + per-repo) | ❌ | ✅ | ✅ |
| Change settings (Slack, freshness config, LLM consent) | ❌ | ❌ | ✅ |
| Reconnect GitHub / Confluence | ❌ | ❌ | ✅ |
| Invite / remove / promote / demote members | ❌ | ❌ | ✅ |
| Add / remove Champion assignments | ❌ | ❌ | ✅ |

### Champion is orthogonal, not a 4th tier

Champion is **per-service ownership metadata**, not a global role. A user can be:
- `Viewer` AND `Champion-of-billing` (sees everything; approves only billing docs)
- `Approver` AND `Champion-of-billing` (approves anything; UI flags billing proposals as "your service")
- `Owner` AND no Champion assignments

**Champion enforcement (Phase 4 of Tier B):** when a proposal targets a doc owned by service X, ONLY the Champion-of-X (or an Owner — Owners can always approve) may approve it. Approvers without Champion-of-X assignment get 403.

**Graceful degradation:** docs without an assigned Champion fall back to "any Approver+ can approve." Customer can roll Champions out incrementally without locking up the entire approval flow on day 1.

### Clerk → AntAtlas role mapping (B15)

| Clerk org role | AntAtlas role (auto) |
|----------------|---------------------|
| `admin` (Clerk's name for org admin) | **Owner** |
| `basic_member` | **Viewer** |

**Approver is never auto-assigned.** Owners promote members to Approver explicitly via Settings UI. This avoids "10 Clerk admins → 10 Owners" sprawl and forces deliberate decision about who can approve.

---

## Consequences

### Positive

- **Customer-explainable matrix.** "Can the EM approve doc updates?" → look at the table.
- **Sane defaults.** New invite arrives via Clerk → lands as Viewer (cannot accidentally approve). Promotion is an explicit Owner action with audit-log entry.
- **Orthogonal Champion concept** keeps role count low (3) while still allowing service-ownership-driven approval. Doesn't bloat the role enum.
- **Forward-compat with Tier C.** B17 (per-team scoping) layers cleanly on top — teams are another orthogonal dimension. B16 (SCIM) maps SCIM Group resources to roles 1:1.
- **Postgres enum** prevents junk values at the DB layer; Zod guard at the app layer catches them earlier (already shipped as part of A1).

### Negative

- **Migration risk.** Existing data has `"owner"` and `"member"` lowercase. Migration must `ALTER TYPE ... USING role::text::role_enum` with a case-folding cast. Backfill: `"owner"` → Owner, `"member"` → Viewer. Down-cast scripts are now schema-incompatible (intentional).
- **"Why is my new teammate Viewer-by-default?"** is a Tier A → Tier B mental-model shift the customer needs explained once. Mitigation: Settings → Members invite-flow UI surfaces role on the invite and on every member row.
- **Champion-of-X without explicit assignment ≠ blocked.** Some customers may EXPECT the absence of a Champion to mean "no one can approve." We chose graceful degradation instead. Documented prominently in Settings → Champions help text.

### Neutral

- We do not add `Admin` as a distinct role between Approver and Owner. Reason: at customer sizes < 100, the distinction collapses ("Owner can do everything"). When/if customer demands it, B-NEW can split Owner into Owner + Admin (Admin = invite + role mgmt but not billing).

---

## Alternatives rejected

### Alt A: Two-tier (Owner / Member)

What we have today. Rejected because:
- No middle ground for "trusted senior IC who should approve, but shouldn't change Slack settings."
- Customer security explicitly asks for an Approver concept distinct from Admin.

### Alt B: Five-tier (Owner / Admin / Approver / Reviewer / Viewer)

Too many. Customers won't remember the difference between Reviewer and Viewer. The Linear / Notion / Slack convention is 3 tiers. Don't innovate on something that has a strong industry default.

### Alt C: Permission-based (no roles, just permissions)

E.g. `can_approve: bool`, `can_invite: bool`, `can_sync: bool`. Maximum flexibility. Rejected because:
- Customer admins have to think about 12 permissions per user instead of "Owner / Approver / Viewer."
- Compliance documents want roles (named groupings), not permission matrices.
- Tier C SCIM Group → role mapping is much cleaner with roles than with permission bundles.

### Alt D: Champion as a 4th role tier

I.e. add `Champion` to the enum: `Owner > Approver > Champion > Viewer` OR `Owner > Champion > Approver > Viewer`. Rejected because Champion is **per-service**, not global. Forcing it into the hierarchy means a user who's Champion-of-billing has the SAME tier-power on docs they don't own — which is the opposite of what enforceable Champions provides.

---

## Implementation

See `tasks/multi-provider-roadmap.md` and the Tier B phases in the original plan file:
- **Phase 1 B9:** schema migration `role: String → OrgMemberRole enum`
- **Phase 1 B10:** `requireRole` middleware
- **Phase 1 B15:** Clerk webhook role mapping (admin → Owner, else → Viewer)
- **Phase 4 (Champion enforceable):** Champion-of-service check in approve/dismiss/retry handlers

---

## References

- A1 — `OrganizationMember` model: `packages/shared/prisma/schema.prisma:117`
- A1 post-review — Zod role guard: `packages/shared/src/orgMemberRole.ts`
- A3 — `request.membership.role` populated by resolver: `packages/api/src/middleware/orgContext.ts:50-75`
- B8 — Champion FK: `packages/shared/prisma/schema.prisma:698+`
- ADR-001 — Doc-provider abstraction (related; Champions are provider-agnostic by ADR-001's design)
