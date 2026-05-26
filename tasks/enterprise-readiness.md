# Enterprise Readiness — deferred features

Status: AntAtlas is on **Clerk Pro** today. This file lists features that REQUIRE Clerk Enterprise plan ($2-15K/мес) and the customer-side triggers that justify the upgrade. Do NOT implement preemptively — wait for a customer with concrete ARR potential.

---

## When to upgrade AntAtlas to Clerk Enterprise

Upgrade to Enterprise on AntAtlas side ONLY when ALL of these hit:

1. **Identified customer lead** in discovery call mentions Okta / AzureAD / OneLogin / Ping
2. **Deal size** > $30K ARR (Enterprise plan amortizes only above this)
3. **Customer security/compliance team** asks specifically about SCIM auto-deprovision or SAML federation
4. **Timeline pressure** — customer can't sign without SAML/SCIM

If only #1 is true → start a 2-week clock; if no contract by then, stay Pro.

---

## Enterprise-gated features (do later)

### B16. SCIM provisioning (RFC 7644)

**Trigger:** Customer's HR fires someone → access must be removed within minutes, not days. Or: customer has 100+ engineers and manual user management is unacceptable.

**Scope (5-7 days):**
- New endpoints under `/scim/v2/`:
  - `GET /Users` (list with filter), `GET /Users/{id}`, `POST /Users`, `PATCH /Users/{id}`, `DELETE /Users/{id}`
  - `GET /Groups`, `POST /Groups`, `PATCH /Groups/{id}` (maps to OrganizationMember role groups)
- New `tokens` table: SCIM bearer tokens (one per customer Okta tenant)
- Bridge SCIM operations → existing `OrganizationMember` upsert path
- Hot zones in existing code that already extend cleanly:
  - `packages/shared/prisma/schema.prisma` — `ProcessedWebhookEvent.provider` already accepts `"scim-okta"` / `"scim-azure"` (see B6 design)
  - `packages/api/src/routes/clerkWebhook.ts` — patterned identically to future `scimRoute.ts`
- Customer-facing onboarding doc: "How to setup AntAtlas as SCIM target in Okta/Azure"
- E2E test: Okta dev tenant → provision user → verify in AntAtlas → deactivate in Okta → verify deactivatedAt set

### B-SAML. SAML 2.0 SSO federation

**Trigger:** Customer says "we can only log in via our corporate IdP, не через Clerk's email/password" OR customer is on Clerk Enterprise themselves.

**Scope (3-4 days):**
- Clerk handles SAML config in their dashboard (no AntAtlas code change for the auth flow itself)
- AntAtlas only needs:
  - Settings UI to upload SAML metadata XML (passes through to Clerk's SAML API)
  - Show "SAML active for this org" status chip
  - Docs explaining IdP setup steps per provider (Okta, AzureAD, Google Workspace, OneLogin)

### B-Audit. Clerk-side audit log integration

**Trigger:** Customer's SOC2 / ISO27001 audit requires identity-provider audit trail.

**Scope (1 day):**
- Read Clerk audit log via `clerkClient.audit_logs.list()` (Enterprise-only API)
- Expose в `/api/v1/audit/clerk-events?since=...` (mirrors B2 pattern)
- Merge with `OrgAuditEvent` in the Activity panel

### B-Residency. Custom data residency (EU-only / US-only enforcement)

**Trigger:** GDPR-regulated EU customer requires "no data leaves EU" guarantee.

**Scope:** 0 days of code — switch Clerk environment to EU region. But cost: separate Postgres + Redis in EU region, Anthropic API calls must go through their EU endpoint. **This is infra, not feature work.**

---

## Code already "Enterprise-ready" (no rework needed when triggered)

These design choices were made deliberately to keep Enterprise path cheap:

- ✅ **Webhook dedup by provider+id** (B6 `ProcessedWebhookEvent.provider` field) — accepts "clerk" today, "scim-okta" tomorrow with no schema change
- ✅ **OrganizationMember not coupled to Clerk** — schema treats `clerkUserId` as opaque; SCIM IDs go in same field
- ✅ **Audit log is provider-agnostic** (A7 `OrgAuditEvent.userId` is just a string; SCIM-provisioned user IDs work as-is)
- ✅ **Role enum (when added in B9)** maps cleanly to SCIM Group resources

---

## Pro-tier limits to track (when to actually upgrade)

Clerk Pro plan has soft limits — watch these:

| Limit | Pro tier | When it hurts |
|-------|----------|---------------|
| Monthly Active Users (MAU) | 10K free, $0.02 each above | At $200/mo per 10K extra MAU = breakeven vs Enterprise at ~50K MAU |
| Organizations (Teams) | Unlimited | — |
| Webhook deliveries | Unlimited | — |
| Custom SSO providers | Standard set only | If customer wants weird IdP (e.g. Workday SSO) → Enterprise |
| Data export | Manual via API | Compliance audit asks for "monthly user export" → automate manually until painful |

---

## Decision log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-05-26 | Stay on Clerk Pro for multi-user pilot | No identified Enterprise lead. All Tier A + Tier B features work on Pro. Save $2-15K/мес and ~3 weeks of dev time until customer demand is concrete. |
