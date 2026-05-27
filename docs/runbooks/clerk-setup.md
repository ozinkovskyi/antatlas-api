# Clerk setup runbook (S1 — pre-demo operational checklist)

Audience: AntAtlas founder / engineer preparing the first multi-user
pilot. Three steps, ~1-2 hours total. Stop at the deploy gate if the
API isn't live yet — sub-section §2b walks through testing the webhook
against localhost via `ngrok` so you can validate end-to-end before
deploy.

---

## §1. Confirm Clerk plan tier (S1.1) — 5 minutes

Multi-user requires the Clerk **Pro** plan or higher. The Free plan
does not include Organizations + Webhooks at the level we use.

1. Open https://dashboard.clerk.com/.
2. Switch to the AntAtlas Clerk application (top-left selector).
3. Click your account avatar (top-right) → **Billing**.
4. Confirm the active plan reads **Pro** (or any paid tier above).

**If the plan is Free:**

- Upgrade to Pro. The pricing page at the top of Billing shows the
  upgrade button.
- Do NOT proceed to §2 until the upgrade is active. Clerk silently
  disables webhook delivery on Free; the `organizationMembership.*`
  events will never fire.

**If the plan is Pro+:**

Proceed to §2. There's no separate customer-side Clerk check — every
customer's "AntAtlas org" lives inside our single Clerk application,
not in their own Clerk account.

---

## §2. Register the membership webhook (S1.2)

### §2a — When the prod API IS deployed

1. Open Clerk dashboard → **Configure** (left rail) → **Webhooks**.
2. Click **Add Endpoint**.
3. **Endpoint URL** — set to the deployed API origin plus
   `/api/v1/webhooks/clerk`. Example:
   ```
   https://api.antatlas.com/api/v1/webhooks/clerk
   ```
4. **Description** — `AntAtlas membership sync`.
5. **Message Filtering → Event types** — subscribe to ONLY these three:
   - `organizationMembership.created`
   - `organizationMembership.updated`
   - `organizationMembership.deleted`

   (Don't subscribe to the broader `organization.*` set — they're
   not handled and just add noise to the delivery log.)
6. Click **Create**.
7. On the newly created endpoint's detail page, copy the **Signing
   Secret** (`whsec_...`).
8. In your prod env, set:
   ```
   CLERK_WEBHOOK_SECRET=whsec_<that-value>
   ```
9. Restart the API so it picks up the new env var. Verify by hitting:
   ```sh
   curl -sS https://api.antatlas.com/api/v1/health
   # should still return { ok: true }
   ```
10. Back in Clerk, the webhook endpoint page has a **Send Example**
    button. Click it for each of the three event types and confirm
    each delivery shows **HTTP 200** in the delivery log.

### §2b — Before deploy: test the webhook end-to-end via ngrok

If the prod API isn't deployed yet but you want to verify the webhook
plumbing locally before exposing it to a customer, use `ngrok` to
tunnel the Clerk dashboard at your localhost.

```sh
# Terminal 1 — start the API + worker
cd antatlas-api
docker compose up -d
pnpm dev:restart

# Terminal 2 — start ngrok (install once: `brew install ngrok`)
ngrok http 3001
# Note the https:// forwarding URL that ngrok prints,
# e.g. https://1234abcd.ngrok-free.app
```

Then follow §2a using the ngrok URL instead of the deployed origin:

- Endpoint URL → `https://1234abcd.ngrok-free.app/api/v1/webhooks/clerk`
- Put `CLERK_WEBHOOK_SECRET=whsec_...` into your **local** `.env`
  (currently absent — the API returns 503 on webhook calls without it).
- Restart the API (`pnpm dev:restart`).

Trigger an invite from Clerk dashboard → check the API logs for
`clerk.webhook.received` then `clerk.webhook.member_created`. If both
fire, the plumbing is healthy and you can proceed to deploy with
confidence.

ngrok URLs are ephemeral — remove the test endpoint from Clerk
dashboard once you're done so it doesn't 503 every time the tunnel
restarts.

---

## §3. Decide invite policy with the customer admin (S1.3)

This is a conversation, not a config change. Recommended default and
the questions to walk the customer through:

### Recommended default

- **Customer admin (1 person)** — Clerk `admin` → AntAtlas Owner.
  Handles billing, settings, member management.
- **Everyone else (≤ 16 engineers)** — Clerk `basic_member` → AntAtlas
  Viewer. Owner promotes to Approver as needed.

The Champion attribute is orthogonal — assign Champions per service
through the API once the team is onboarded (see
`docs/features/multi-user.md` §"Champion (orthogonal)" for the
recipe).

### Questions to ask the admin during onboarding

1. **"Who's the operations owner on your side?"** — that person gets
   Clerk `admin`, becomes the AntAtlas Owner. One per org is
   recommended; two is the maximum healthy number.
2. **"How big is the team that needs access?"** — informs whether
   Tier B (current) is enough or Tier C (SCIM, per-team scoping) is
   needed. Tier C triggers from `tasks/multi-user-tier-c-backlog.md`.
3. **"Do you have services with named owners?"** — if yes, list them.
   We'll set Champions for those service↔owner pairs so approvals
   stay with the right people. If they don't think in services yet,
   skip Champions until later — graceful degradation lets any
   Approver act.
4. **"Compliance asks?"** — SSO / SAML / SCIM provisioning. If yes →
   Tier C, requires Clerk Enterprise plan and engineering work. Note
   it but don't block the pilot.

### What NOT to promise

- No SSO / SAML on the current Clerk Pro plan.
- No per-team data isolation (every Approver sees every doc).
- No machine-account API tokens (CI integration is manual today).
- No date-range / CSV audit export (only pageSize ≤ 100 via API).

---

## Verification gate before customer demo

Once §1-§3 are done, run the full smoke test in
`docs/runbooks/multi-user-smoke-test.md`. If all 10 steps pass, the
branch is demo-ready.

If any step fails:

| Failure | Likely root cause |
|---|---|
| Webhook 503 in Clerk delivery log | `CLERK_WEBHOOK_SECRET` not set on the deployed API; restart after setting |
| Webhook 401 in Clerk delivery log | Signing secret mismatch — re-copy from Clerk dashboard and redeploy |
| `organizationMembership.created` fires but no row in DB | Clerk org isn't bound to an AntAtlas org yet; the user who fired the invite needs to first sign up + create an org via AntAtlas UI |
| `organizationMembership.updated` doesn't change AntAtlas role | Expected — Clerk role changes are no-op'd in `clerkWebhook.ts:157`. Promote via AntAtlas Settings instead. |
