# Multi-user (Tier A + Tier B)

Audience: customer admins (Owner role) onboarding their team to AntAtlas.
Secondary: AntAtlas engineering reference for invariants the UI gates on.

---

## What changed

AntAtlas now supports a real team. Before this work the system supported one
active user per organization with no role enforcement and no honest attribution
("who approved this?", "who connected GitHub?" — both invisible). After this
work the same org can carry an Owner, several Approvers, and any number of
Viewers; every mutation has identity behind it; and Owners can hand off the
billing/integration seat without exporting a single OAuth token.

## Roles

Three roles, one per member. Roles compose with one orthogonal concept
(Champion), explained below.

| Role | Can read | Can approve / dismiss proposals | Can change settings | Can manage members |
|---|---|---|---|---|
| **Owner** | yes | yes | yes | yes |
| **Approver** | yes | yes (subject to Champion gate) | no | no |
| **Viewer** | yes | no | no | no |

The role hierarchy is strict: every Owner action is allowed for Approver+, every
Approver action is allowed for Viewer+. The role is stored on
`OrganizationMember.role` (Postgres enum `OrgMemberRole {Owner, Approver, Viewer}`).

### Champion (orthogonal)

A **Champion** is an attribute attached to a `(user, service)` pair, not a
role. When a service has at least one Champion assigned, only those Champion
users (plus any Owner) can approve proposals that target docs linked to that
service. When a service has no Champion, the gate degrades gracefully — any
Approver+ can approve. This lets customers introduce Champions incrementally,
one service at a time, without locking the entire approval flow on day one.

Champions are stored in the `Champion` table and surfaced read-only on the
Settings page (via `useSettings().champions`). A dedicated **Settings →
Champions** management UI is not yet shipped for this pilot — Owners
set Champions via the API for now:

```sh
# Assign Alice as Champion of the "billing" service.
curl -X POST https://<api-host>/api/v1/settings/champions \
  -H "Authorization: Bearer $CLERK_SESSION_JWT" \
  -H "Content-Type: application/json" \
  -d '{"clerkUserId":"user_alice","serviceName":"billing"}'

# Remove a Champion by row id.
curl -X DELETE https://<api-host>/api/v1/settings/champions/<champion-id> \
  -H "Authorization: Bearer $CLERK_SESSION_JWT"
```

Tracked for UI follow-up in `tasks/multi-user-tier-c-backlog.md`. If a
pilot customer needs this on day one, escalate.

## Inviting a teammate

AntAtlas uses Clerk for identity. New members are invited through the Clerk
dashboard, not from inside AntAtlas. **Before the first invite, the Clerk
webhook must be registered against the deployed API** — see
`docs/runbooks/clerk-setup.md` for the one-time setup. The flow:

1. Open the Clerk dashboard (Organizations → your AntAtlas org → Members).
2. Click **Invite member**. Choose either `admin` or `basic_member`.
3. The invitee receives an email, clicks the link, and lands on AntAtlas
   automatically signed in.
4. AntAtlas receives the `organizationMembership.created` webhook and creates
   an `OrganizationMember` row with role derived from the Clerk role:
   - Clerk `admin` → AntAtlas **Owner**
   - Clerk `basic_member` → AntAtlas **Viewer**
5. The new member appears in **Settings → Members** within ~30 seconds.

Why no in-app invite form? Two reasons:
- Clerk is already the identity source of truth — duplicating that surface
  invites drift and a second consent flow.
- The Clerk dashboard handles SSO, password reset, MFA, and audit centrally.
  Reproducing those in AntAtlas would have been weeks of work for no net
  capability the customer didn't already have.

See `tasks/adr-003-invite-flow-via-clerk.md` for the full decision.

## Promoting Approvers

After a teammate accepts the invite they're a Viewer by default (unless they
came in as Clerk `admin`, in which case they're an Owner). To make them an
Approver:

1. Open **Settings → Members** in AntAtlas.
2. Find their row.
3. Click **Promote** (only Owners see this button).

The promotion is recorded in the org audit log (`OrgAuditEvent`,
`action: "member.role.changed"`) so any reviewer can answer "when did Bob
become an Approver?" without a database query.

## Removing a teammate

Two options, with one important difference:

- **Soft-remove from AntAtlas only** — Settings → Members → **Remove**. The
  row is marked deactivated, Clerk sessions are force-revoked so the user
  loses access within seconds, and audit references stay intact. Use this
  when the person is staying on the team but should no longer touch
  AntAtlas.
- **Fully off-board** — also remove them from the Clerk organization. This
  fires the `organizationMembership.deleted` webhook which also marks the
  AntAtlas row deactivated. Use this when the person leaves the company.

The **last Owner** can not be demoted or removed — the org would lock itself
out of settings and member management. Promote another member to Owner first.

## Approval flow in practice

When a proposal needs review:

1. AntAtlas's drafter produces a proposed Confluence update from recent code
   changes.
2. The proposal appears in:
   - **Freshness page** — for everyone who opens the doc's row.
   - **My queue** — for the Champion(s) of the matched service, with a
     **Yours** badge. Approvers who aren't Champion of any matched service
     see an empty My queue.
3. An Approver+ opens the proposal, reads the diff, and either:
   - **Approves & publishes** — the writeback worker applies it to Confluence.
     The attribution footer on the page reads "Updated via AntAtlas. Approved
     by &lt;Name&gt; on &lt;date&gt;." (rendered in provider-native syntax —
     see `packages/shared/src/docProviders/footer.ts`).
   - **Rejects** with a structured category (`wrong-scope`, `low-confidence`,
     `out-of-date`, `other`) and free-text reason.
4. The decision lands in the `OrgAuditEvent` log.

Viewers do not see Approve or Reject buttons — they see a "Read-only" hint
instead. The backend re-checks roles via `requireRole`; the UI hide is purely
the UX polish.

## What's visible to whom

| Surface | Owner | Approver | Viewer |
|---|---|---|---|
| Freshness dashboard | yes | yes | yes |
| Proposal diff view | yes | yes | yes |
| Approve / Reject buttons on a proposal | yes | yes (gated by Champion if assigned) | no |
| Settings → Members list | yes | yes (read-only) | yes (read-only) |
| Settings → Members **promote / demote / remove** | yes | no | no |
| Settings → Champions list | yes | yes (read-only) | yes (read-only) |
| Champions CRUD (API today, UI tracked) | yes | no | no |
| Settings → Advanced (Freshness tuning, Drafter budget, Retention) | yes | hidden | hidden |
| Settings → AI-drafts consent toggle | yes (toggle) | read-only chip | read-only chip |
| Repository delete | yes | no | no |
| Sync trigger | yes | yes | no |

Where a button is hidden in the UI it is also rejected on the API. The UI
just removes the dangling affordance.

## Audit log

Every mutation is recorded in `OrgAuditEvent` with the actor's Clerk user ID,
the action, and metadata. Surfaced in **Settings → Recent Activity**, which
pages 20 rows by default (configurable up to 100 per request via the
`pageSize` query param — see `packages/api/src/routes/audit.ts`). Today
AntAtlas does not expose a date-range search or CSV export. Tracked for
follow-up in `tasks/multi-user-tier-c-backlog.md`.

Retention: 365 days by default, configurable via the Retention panel in
Advanced settings.

## Admin smoke test (run on day one)

A customer admin can run these five steps to verify the multi-user
plumbing is working in their environment:

1. **Clerk webhook fires.** Invite a teammate from Clerk dashboard,
   then within 30s check `Settings → Members` in AntAtlas — they
   appear with role Viewer (or Owner if they came in as Clerk admin).
2. **Promotion works.** As Owner, promote the new Viewer to Approver.
   Check `Settings → Recent Activity` for a row reading
   `member.role.changed` with your name as the actor.
3. **Champion enforcement works.** Assign Alice as Champion of one
   service (via the curl recipe above). When Bob (Approver, not
   Champion of that service) opens a proposal on that service and
   clicks Approve, the API returns 403 `NOT_CHAMPION_OF_SERVICE`.
4. **Graceful degradation works.** When the proposal targets a
   service with NO Champion assigned, Bob's Approve succeeds.
5. **Soft-delete revokes sessions.** Remove a teammate from
   `Settings → Members`. They get 404 / unauthorized on their next
   API call within ~10 seconds.

If any step fails, the multi-user plumbing isn't healthy — escalate
before the pilot rolls out further.

## Known limitations (Tier C, not yet shipped)

- **SAML / SCIM provisioning** — requires Clerk Enterprise. Trigger to
  prioritize: customer compliance request.
- **Per-team scoping** — every member sees every repo/doc in the org. No
  sub-team data isolation.
- **Notification preferences** — proposals fire a single global Slack
  webhook; there's no per-user "mute" or DM yet.
- **Machine accounts** — there's no API token surface for CI / scripts.
  All access is human-Clerk-session-based today.

If a pilot conversation surfaces one of these as a blocker, escalate to
the Tier C backlog in `tasks/multi-user-backlog.md`.

## File map (for AntAtlas engineering)

| Concern | Path |
|---|---|
| Role enum + Zod schema | `packages/shared/src/orgMemberRole.ts` |
| Member table | `packages/shared/prisma/schema.prisma` (model `OrganizationMember`) |
| Auth: who am I + my org | `packages/api/src/middleware/orgContext.ts` |
| Role gate | `packages/api/src/middleware/requireRole.ts` |
| Member CRUD endpoints | `packages/api/src/routes/team.ts` |
| Clerk webhook sync | `packages/api/src/routes/clerkWebhook.ts` |
| Champion gate | `packages/api/src/lib/championGuard.ts` |
| Audit log helper | `packages/api/src/lib/audit.ts` |
| Front-end role chip + gates | `antatlas-app/src/components/dashboard/TopBar.tsx`, `src/pages/SettingsPage.tsx`, `src/components/dashboard/ProposalRow.tsx` |
| "My queue" page | `antatlas-app/src/pages/MyQueuePage.tsx` |

## ADRs referenced

- `tasks/adr-001-doc-provider-abstraction.md` — why AntAtlas is the
  source-of-truth for attribution, not Confluence.
- `tasks/adr-002-role-model.md` — three-tier Owner/Approver/Viewer + orthogonal Champion.
- `tasks/adr-003-invite-flow-via-clerk.md` — Clerk owns invites, AntAtlas owns role management only.
