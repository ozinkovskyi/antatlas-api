# Multi-user pre-demo smoke test

Audience: AntAtlas engineer running the dry-run before the first
customer demo. Pair this with `docs/features/multi-user.md` for the
"why" behind each step.

Goal: validate the full multi-user surface (invite → promote →
Champion assignment → enforcement → graceful degradation → soft-delete
→ session revoke → audit) on a local stack before exposing it to the
customer. ~30 minutes if everything works; longer if a stage fails
(in which case stop and fix, do not paper over).

## Preconditions

- Local `docker compose up -d` running Postgres + Redis.
- `.env` populated with `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`,
  `CLERK_WEBHOOK_SECRET`, `DATABASE_URL`, `SHADOW_DATABASE_URL`.
- Clerk org configured for the test (a sandbox org, not production).
- Three Clerk test users available: `alice@example.com` (Owner-ish),
  `bob@example.com` (will be promoted to Approver + Champion of
  billing), `carol@example.com` (stays Approver, NOT Champion of
  billing).
- A test Confluence connection (a sandbox space the test users can
  approve writes against).

## Step 1 — Reset local state

```sh
cd antatlas-api
docker compose down -v && docker compose up -d
pnpm db:migrate
pnpm db:generate
pnpm dev:restart   # starts api on 3001 + worker
pnpm --filter antatlas-app dev   # ui on 8080
```

Expected: API health endpoint at `localhost:3001/api/v1/health`
returns `{ ok: true }`. UI loads `localhost:8080/auth/login`.

## Step 2 — Create org as Alice (User A, Owner)

1. Sign up as Alice in the UI.
2. Complete onboarding (connect GitHub + Confluence sandbox).
3. Verify `Settings → Members` shows exactly one row (Alice, role Owner).
4. Verify TopBar shows the Owner chip.

If the row isn't there: the Clerk webhook didn't fire — check
`CLERK_WEBHOOK_SECRET` and that the webhook URL is registered.

## Step 3 — Invite Bob (User B, will be Approver)

1. From the Clerk dashboard → AntAtlas org → Members → Invite, send
   an invite to `bob@example.com` with role `basic_member`.
2. Bob accepts the invite (separate browser / incognito).
3. Within 30 seconds, Alice sees Bob appear in `Settings → Members`
   with role **Viewer**.
4. Verify Bob's TopBar shows the Viewer chip.

## Step 4 — Promote Bob to Approver

1. As Alice, in `Settings → Members`, click **Promote** on Bob's row.
2. Bob's row badge flips to **Approver**.
3. `Settings → Recent Activity` shows a `member.role.changed` row with
   Alice as the actor and Bob as the target.

## Step 5 — Assign Bob as Champion of billing

(Champion management is API-only today — see
`docs/features/multi-user.md`.)

```sh
# From Alice's session cookie / JWT
curl -X POST http://localhost:3001/api/v1/settings/champions \
  -H "Authorization: Bearer $ALICE_JWT" \
  -H "Content-Type: application/json" \
  -d '{"clerkUserId":"user_bob","serviceName":"billing"}'
```

Verify `Settings → Champions` (currently a read-only list) shows Bob.

## Step 6 — Bob approves a billing proposal

1. Pick an open proposal whose match is on the `billing` service.
2. Bob opens it → sees the **Yours** badge in the proposal header.
3. Bob's `My queue` page (`/dashboard/queue`) lists this proposal.
4. Bob clicks Approve & publish.
5. The proposal flips to `applying`, then `applied` within ~10s.
6. Confluence page footer reads:
   `Updated via AntAtlas. Approved by Bob on <date>.`

## Step 7 — Invite Carol; verify Champion enforcement

1. Invite `carol@example.com` via Clerk → she lands as Viewer.
2. As Alice, promote Carol to Approver.
3. Carol opens a DIFFERENT billing proposal and clicks Approve.
4. Expected: 403 `NOT_CHAMPION_OF_SERVICE` with the response body
   naming Bob's clerkUserId as the allowed approver.
5. UI behaviour: the Approve button on Carol's view fires a toast
   "Only Champion or Owner can approve" — verify the copy is friendly,
   not a raw error.

## Step 8 — Graceful degradation for services with no Champion

1. Pick a proposal whose match is on a service with NO Champion
   assigned.
2. Carol (Approver, not Champion of anything) clicks Approve.
3. Expected: the approve succeeds. This is the graceful degradation
   path — verify the audit log shows Carol as actor.

## Step 9 — Demote Bob; verify Approve hides

1. As Alice, in `Settings → Members`, demote Bob (Approver → Viewer).
2. Bob refreshes → TopBar flips to Viewer chip.
3. Bob opens a proposal → Approve button is replaced by a "Read-only"
   hint. Reject button also gone.
4. Direct API call: `POST /proposals/<id>/approve` with Bob's token
   returns 403 `FORBIDDEN_ROLE`.

## Step 10 — Remove Bob; verify Clerk sessions revoked

1. As Alice, in `Settings → Members`, click **Remove** on Bob's row.
2. Confirm the dialog.
3. Within ~10s, Bob's next API call returns 401 / 404 (Clerk session
   force-revoked).
4. Bob's row in `Settings → Members` shows as `Deactivated`.
5. `Settings → Recent Activity` shows `member.removed` with Alice as
   the actor.

## Acceptance criteria

All 10 steps complete with the expected outcomes. If any step fails:

| Failure | Likely cause |
|---|---|
| Webhook never fires (step 3) | `CLERK_WEBHOOK_SECRET` mismatch, Svix signature failing |
| Champion enforcement skipped (step 7) | Service name on the match doesn't match what's in Champion row (string compare); check `match.service.name` |
| Approve returns 500 instead of 403 (step 9) | `requireRole` plugin not wired; check `proposals.ts:384` |
| Session revoke doesn't happen (step 10) | Clerk API rate-limit hit silently — see `team.ts:168-185` warn log |

If all 10 pass, the branch is demo-ready. Commit the smoke-test result
to `tasks/multi-user-demo-checklist.md` with the date + reviewer name.
