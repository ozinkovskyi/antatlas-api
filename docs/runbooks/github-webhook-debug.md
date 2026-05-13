# GitHub webhook delivery debug runbook

**Symptom:** AntAtlas dashboard shows stale data; doc-freshness states don't react to real pushes; `RepoChangeEvent.source` is exclusively `backfill`.

**Root signal:** zero `RepoChangeEvent` rows with `source IN ('push','pr_merge')` over the last 24 h despite real commits on connected repos.

```sql
SELECT source, COUNT(*) AS n, MAX("receivedAt") AS last_seen
FROM repo_change_events
WHERE "receivedAt" > NOW() - INTERVAL '24 hours'
GROUP BY source
ORDER BY n DESC;
```

If this returns only `backfill` rows, follow the steps below.

---

## 1. Confirm the webhook receiver is being hit at all

J1 added a diagnostic log on every inbound POST `/api/v1/webhooks/github`, BEFORE the signature check. The log line is keyed by `github.webhook.received`:

```bash
flyctl logs -a <api-app> | grep github.webhook.received
# or, locally:
tail -F .logs/api.log | grep github.webhook.received
```

You should see one structured log per GitHub push/PR-merge. Each entry includes:

| Field | Meaning |
|---|---|
| `eventType` | `push`, `pull_request`, `installation`, etc. (from `X-GitHub-Event`) |
| `deliveryId` | GitHub's unique delivery ID (from `X-GitHub-Delivery`) — paste into GitHub UI to inspect |
| `bodyBytes` | Raw body size |
| `hasSignature` | True if `X-Hub-Signature-256` was set |
| `signatureValid` | True if our HMAC matches GitHub's |

**Body bytes are NEVER logged.** Only metadata. Confirmed by the route-level test.

### If `github.webhook.received` does NOT appear

GitHub isn't reaching the API host at all. Likely causes:

1. **Webhook URL stale on the GitHub App.** Open the App's settings → Webhook tab → confirm the URL matches your current API host's `/api/v1/webhooks/github`. Most common after a host rename / migration.
2. **API host not publicly reachable.** GitHub needs to POST from `140.82.x.x` ranges. Check your firewall / Cloudflare rules / local tunnel (`ngrok`, `cloudflared`).
3. **GitHub App suspended / disabled.** Open the App page → check for a warning banner.
4. **Recent deliveries failing on GitHub's side.** Open the App's "Recent Deliveries" tab — GitHub keeps a 30-day log with the full request + response. If you see 5xx responses there, the API is rejecting the body before reaching our route — check API logs upstream.

### If `github.webhook.received` appears but `signatureValid: false`

The receiver is being hit, but our HMAC doesn't match GitHub's. Causes:

1. **`GITHUB_WEBHOOK_SECRET` env var drifted.** Most common cause. Confirm:
   ```bash
   flyctl ssh console -a <api-app> -C 'env | grep GITHUB_WEBHOOK_SECRET'
   ```
   Compare against the secret set on the App's Webhook tab in GitHub. If they differ, fix one side. Rotation is fine — set them to the same value and redeliver from GitHub's UI.
2. **Body altered in flight.** Some reverse proxies / API gateways re-encode JSON. If you have one in front of Fastify, ensure it passes the raw body untouched. Our handler uses `addContentTypeParser` to capture the raw string before any JSON parsing.

### If `github.webhook.received` + `signatureValid: true` but still no `RepoChangeEvent` rows

The webhook is accepted but not producing rows. Causes:

1. **eventType is not `push` or `pull_request`.** Many GitHub events fire on the same webhook (e.g. `installation`, `repository`, `member`). Our route only writes `RepoChangeEvent` for `push` and merged `pull_request`. Check the log's `eventType` field — if it's something else, that's expected and the dashboard isn't downstream of those events.
2. **Repo not in our `Repository` table.** The push event payload includes a `repository.id` from GitHub. We look it up against `Repository.githubRepoId`. If the repo was added to the App AFTER our last ingestion, we don't know about it yet. Trigger a sync from the dashboard, or POST `/api/v1/sync`.
3. **`processPushEvent` BullMQ job failed.** Check worker logs for the job ID returned in the webhook log. Likely a Postgres error or a missing field — file as a worker bug.

---

## 2. Force a redelivery to test a fix

After making changes:

1. Open the GitHub App's "Recent Deliveries" tab.
2. Find any past push delivery.
3. Click "Redeliver". GitHub re-POSTs the exact same body + signature.
4. Watch your API logs for `github.webhook.received` + verify `RepoChangeEvent` shows up:

```sql
SELECT "commitSha", source, "receivedAt"
FROM repo_change_events
WHERE "receivedAt" > NOW() - INTERVAL '5 minutes'
ORDER BY "receivedAt" DESC;
```

If the redelivered event lands with `source='push'`, the fix is good. If not, repeat the triage in §1.

---

## 3. Operational checklist (do this once per environment)

- [ ] Webhook URL on the GitHub App matches `${API_HOST}/api/v1/webhooks/github`
- [ ] `GITHUB_WEBHOOK_SECRET` env var set + matches the App's webhook secret
- [ ] API host is publicly reachable from GitHub's IP ranges (`140.82.x.x`)
- [ ] The App is installed on every repo the user expects events from
- [ ] `Push events` checkbox is checked in the App's Webhook tab
- [ ] `Pull requests` checkbox is checked in the App's Webhook tab

When all six are green and recent deliveries on the App tab show 200 responses, you should see `source='push'` rows in `repo_change_events` within seconds of a real push.

---

## 4. Known-good test workflow

Push a commit to a connected repo:

```bash
cd <connected-repo>
echo "ping" >> README.md
git add README.md && git commit -m "test: webhook delivery"
git push
```

Within ~5 seconds:

```sql
SELECT "commitSha", "commitHeadline", source, "receivedAt"
FROM repo_change_events
ORDER BY "receivedAt" DESC LIMIT 3;
```

You should see your `test:` commit with `source='push'`. If not, run through §1.
