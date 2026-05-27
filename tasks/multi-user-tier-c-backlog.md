# Multi-user Tier C backlog

Open work surfaced during the Tier A + B pilot that is not yet built.
Each item is gated on customer signal — do not pre-build.

## UI gaps that S3 docs admit

- **Champions management UI** — `Settings → Champions` section with the
  three primitives: list (read), assign (Owner POST), remove (Owner
  DELETE). API exists at `POST/DELETE /api/v1/settings/champions`.
  Trigger to prioritize: a customer admin who isn't comfortable with
  curl. Until built, document the curl recipes in `docs/features/multi-user.md`.
- **Audit log enrichments** — date-range filter + CSV export on
  `Settings → Recent Activity`. API today returns paginated rows
  (`pageSize ≤ 100`). Trigger: a customer auditor who needs to answer
  "what happened between dates X and Y?" without re-fetching pages.

## Post-pilot RBAC features (originally Tier C / B16-B20)

- **SAML / SCIM** — requires Clerk Enterprise plan. Trigger: customer
  compliance ask.
- **Per-team scoping** — `TeamScope` model + `OrganizationMember.teamId`.
  Trigger: customer with ≥2 sub-teams that need hard data isolation.
- **Per-user notification preferences** — Slack DM routing, digest
  opt-in, per-service mute. Trigger: ≥1 customer "stop pinging me"
  request.
- **Machine accounts / API tokens** — for CI / scripts. Trigger:
  customer with automation use case.

## How to claim an item

1. Add a `tasks/adr-NNN-{slug}.md` if the item involves an architectural
   decision (Champion UI does not; SCIM does).
2. Create a feature spec in `docs/features/` describing the contract.
3. Implement on a feat branch following the same workflow as Tier A/B.
