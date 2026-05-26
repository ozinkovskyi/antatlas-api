# ADR-003: Invite flow delegated to Clerk; AntAtlas owns role management only

**Status:** Accepted
**Date:** 2026-05-26
**Decision driver:** B11 (Tier B Phase 2) — invite + member management for the 16+ pilot. Original plan called for AntAtlas-native invite emails via Resend, ~3 days of work.

---

## Context

Tier B requires team-management capability for 16+ org sizes: Owner must be able to add members, change their roles, and remove them. Original scope (~3 days):

1. New `Invitation` table with token, expiry, role
2. `POST /api/v1/team/invite` → email via Resend
3. Accept callback that binds Clerk user → AntAtlas org member
4. Cron sweep for expired tokens (24h TTL)
5. Admin UI for invite form + management

But Clerk already provides:
- Org invites with email delivery (UI + dashboard + API)
- Token generation + expiry handling
- Accept callback wired into Clerk's session
- Member listing

Duplicating Clerk's invite infrastructure means:
- Two email senders (Clerk's + Resend) → confusion + cost
- Two sources of "is this user pending?" → drift risk
- Two URL formats for invite links

---

## Decision

**Use Clerk's native invite UX for adding members. AntAtlas owns role assignment + removal only.**

### Concrete flow

1. **To add a member:** Owner uses **Clerk dashboard** → "Invite member" → enters email + Clerk role (admin or basic_member). Clerk sends the invite email.
2. **Invitee accepts:** lands in Clerk → joins the Clerk org → Clerk fires `organizationMembership.created` webhook → our A2 handler creates the `OrganizationMember` row with role mapped per ADR-002 (admin → Owner, else → Viewer).
3. **To promote a member to Approver:** Owner uses **AntAtlas Settings → Members** → "Promote to Approver" button. Calls `PATCH /api/v1/team/members/:id` with `{role: "Approver"}`. Audit log records the change.
4. **To remove a member:** Owner removes them from **Clerk dashboard** → Clerk fires `organizationMembership.deleted` → our A2 handler soft-deletes via `deactivatedAt`. OR AntAtlas-side `DELETE /api/v1/team/members/:id` for AntAtlas-only deactivation (Clerk membership stays; user can still log in but gets 404 on org-scoped routes).

### What AntAtlas implements

- **`PATCH /api/v1/team/members/:id`** (Owner only) — body `{role: "Owner" | "Approver" | "Viewer"}`. Audit: `member.role.changed` with from/to.
- **`DELETE /api/v1/team/members/:id`** (Owner only) — soft-delete via `deactivatedAt`. Audit: `member.removed`. Does NOT touch Clerk; Owner should also remove from Clerk dashboard for full off-boarding.
- **Settings → Members UI** — promote/demote/remove buttons per row (Owner-gated).
- **"How to invite teammates" help text** — points Owner at Clerk dashboard.

### What AntAtlas does NOT implement

- Email invite delivery (Resend / Postmark integration)
- AntAtlas-side invitation tokens
- AntAtlas-side accept callback (Clerk's webhook is the accept signal)
- "Invitation pending" tracking (Clerk dashboard shows this)

---

## Consequences

### Positive

- **~2 days saved** (Tier B Phase 2 drops from ~3 days to ~1 day).
- **No duplicate email infrastructure.** One sender (Clerk) for invites.
- **One source of truth for "is X a member?"** — Clerk's org membership, mirrored to AntAtlas via webhook.
- **Customer's IT team already uses Clerk dashboard** for adding users to other Clerk-protected apps. Same UX.
- **Clerk's invite UI handles edge cases AntAtlas would re-invent**: bounced emails, re-invite, custom domains, accept flow, MFA enrollment, etc.

### Negative

- **Brand split during onboarding.** Customer sees Clerk's branded invite email, not AntAtlas's. Can be mitigated by Clerk Enterprise's custom-branding (Tier C territory).
- **Owner must use TWO surfaces:** Clerk dashboard for invite/remove, AntAtlas Settings for promote/demote. Documented in help text. Slight learning curve.
- **No "invite as Approver" shortcut.** New members always land as Viewer (per ADR-002 + B15 webhook mapping), then Owner promotes. Extra click. Acceptable: most teams onboard members in batches and promotion is a deliberate decision.

### Neutral

- **Tier C upgrade path** (if customer demands branded invites): build AntAtlas-side invitation table + Resend integration THEN. Scope: ~2 days. The current implementation doesn't preclude it; it just defers it.

---

## Alternatives rejected

### Alt A: AntAtlas-native invite emails (original plan)
~3 days. Two email senders → confusion, customer's deliverability problem amplifies, cost (Resend pricing + Clerk pricing both billed). Rejected for cost/benefit.

### Alt B: Hybrid (Clerk for accept, AntAtlas for email)
Send a custom AntAtlas email containing the Clerk invite URL. Sounds nice, but Clerk's invite URLs are tokenized and time-limited — AntAtlas would have to fetch the URL via Clerk API, then embed it in our email, then track its lifecycle. More glue, more failure modes. Rejected.

### Alt C: AntAtlas-side magic link (no Clerk org membership)
Bypass Clerk Organizations entirely; use AntAtlas-native auth. Massive refactor, contradicts ADR-002. Rejected.

---

## Implementation (B11 revised scope, ~1 day)

| Step | Work |
|------|------|
| 1 | `PATCH /api/v1/team/members/:id` route (Owner-gated via requireRole) — Zod body validation `{role: OrgMemberRole}`, audit log, prevent self-demotion if last Owner |
| 2 | `DELETE /api/v1/team/members/:id` route (Owner-gated) — soft-delete via `deactivatedAt = now()`, audit log, prevent removing self if last Owner |
| 3 | Frontend Settings → Members UI: promote/demote/remove buttons in each row, confirmation modals, Owner-only via `useMe.role` check |
| 4 | "How to invite teammates" help text linking to Clerk dashboard URL pattern: `https://dashboard.clerk.com/apps/<app>/organizations/<org>/members` |
| 5 | Tests: PATCH/DELETE auth + role gating + audit row written + "last Owner" guard |

---

## References

- ADR-001 — Doc-provider abstraction (orthogonal; this ADR is about identity/invite, not docs)
- ADR-002 — Three-tier role model + Clerk admin → Owner default mapping
- A2 — Clerk webhook handler that already syncs membership lifecycle
- B15 — Clerk role → AntAtlas role mapping in webhook
