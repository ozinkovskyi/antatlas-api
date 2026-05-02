# Confluence webhooks — manual setup

**Audience:** Ops registering AntAtlas as a webhook target inside a customer's Confluence Cloud instance.

**When to follow this:** Until [P3.B.1] ships auto-subscription on OAuth callback, every Confluence connection needs a webhook registered manually for real-time freshness updates. Without webhooks, doc-edit events are picked up on the next manual sync (✱).

> ✱ The product still works without webhooks — every freshness compute reads the live Confluence page through `withEphemeralFetch`. Webhooks shorten the lag between "edit in Confluence" and "freshness updates in dashboard" from "next manual sync" to "≤30s".

---

## Pre-requisites

1. The customer has connected Confluence to AntAtlas (OAuth flow complete; Settings → Confluence shows "Connected").
2. The operator running this runbook has Confluence **Site Admin** rights on the customer's instance. Page-level admin is not enough.
3. `CONFLUENCE_WEBHOOK_SECRET` is set in the AntAtlas worker environment. Without it, the receive route returns 503. Coordinate with the customer to share the secret out-of-band (it lives only in AntAtlas's env, never in Confluence's UI).

---

## Step 1 — Get the per-org webhook URL

Open Settings → Confluence in the AntAtlas dashboard, expand **"Real-time updates via webhook"**, and click the copy icon. The URL has the shape:

```
https://api.antatlas.example.com/api/v1/webhooks/confluence?orgId=<your-org-uuid>
```

Notes:

- The `orgId` query parameter is **load-bearing** — the receive route uses it to scope events to the right tenant. Don't strip or alter it.
- The hostname depends on the AntAtlas deployment (production vs. staging).

---

## Step 2 — Register the webhook in Confluence

Confluence's REST-API webhooks endpoint accepts a POST. From an environment with `curl` and the customer's Atlassian admin OAuth token (or a Confluence API token):

```bash
ATLASSIAN_TOKEN=…           # admin-scoped token
CLOUD_ID=…                  # customer's Atlassian cloud id
ANTATLAS_WEBHOOK_URL='https://api.antatlas.example.com/api/v1/webhooks/confluence?orgId=<your-org-uuid>'
SHARED_SECRET=…             # CONFLUENCE_WEBHOOK_SECRET from the AntAtlas worker env

curl -sS -X POST \
  "https://api.atlassian.com/ex/confluence/${CLOUD_ID}/rest/api/webhooks" \
  -H "Authorization: Bearer ${ATLASSIAN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "AntAtlas freshness sync",
    "url": "'"${ANTATLAS_WEBHOOK_URL}"'",
    "events": [
      "page_created",
      "page_updated",
      "page_removed",
      "page_archived",
      "page_restored",
      "page_trashed"
    ],
    "secret": "'"${SHARED_SECRET}"'",
    "active": true
  }'
```

A successful response returns the new webhook id. Save this — you'll need it for unregistration.

---

## Step 3 — Verify

1. Edit a Confluence page in any space the customer has connected.
2. Watch the AntAtlas worker logs:
   ```
   {"name":"processConfluencePageEvent","orgId":"…","pageId":"…","eventType":"page_updated","msg":"Page fingerprint refreshed from webhook"}
   ```
3. Refresh Settings → Data retention to confirm AntAtlas is healthy, or open any freshness row in the dashboard — the page's structural fingerprint should update without a manual sync.

If nothing happens:

- Check the worker logs for `Invalid webhook signature` (401) — the `SHARED_SECRET` you sent to Confluence doesn't match `CONFLUENCE_WEBHOOK_SECRET` in the worker env.
- Check for `Webhook receiver not configured` (503) — `CONFLUENCE_WEBHOOK_SECRET` is unset; coordinate with deployment.
- Check for `Confluence webhook for org without connection — dropping` — the `orgId` query param doesn't match a row in `confluence_connections`. Verify the URL was copied verbatim from Settings.

---

## Step 4 — Unregister (on disconnect or rotation)

When the customer disconnects Confluence in AntAtlas, or when rotating the shared secret:

```bash
WEBHOOK_ID=…                # from Step 2's response

curl -sS -X DELETE \
  "https://api.atlassian.com/ex/confluence/${CLOUD_ID}/rest/api/webhooks/${WEBHOOK_ID}" \
  -H "Authorization: Bearer ${ATLASSIAN_TOKEN}"
```

A 204 response means the subscription is gone. The receive route will start dropping events for this org with `dropped: no_connection` once the AntAtlas-side disconnect completes.

---

## What gets received

Each delivery is a POST to the URL from Step 1 with an `X-Hub-Signature` header (HMAC SHA-256 of the raw body, prefixed `sha256=`). Verified server-side in `verifyConfluenceWebhookSignature` (`packages/api/src/services/confluence.service.ts`).

The receive route reads only:

- `event` (one of the six page event names)
- `page.id` (Confluence page id, string)
- `timestamp` (ms epoch — defaults to receive time when missing)

Everything else in the payload is **dropped at the route boundary**. No prose, no diff, no body — the worker re-fetches via `withEphemeralFetch` to recompute the structural fingerprint.

---

## Auto-subscription roadmap

[P3.B.1] tracks moving this entire flow into the OAuth callback so customers don't go through this runbook at all. Pre-requisites:

- Add `manage:configuration:confluence` (or successor) to the OAuth scope list — needs explicit re-consent from existing customers.
- Generate per-org webhook secrets so secret rotation is per-tenant ([P3.B.2]).
- Store `webhookId` + `webhookSecret` (encrypted) on `ConfluenceConnection` so disconnect can unsubscribe.

Until then, this runbook is the path.
