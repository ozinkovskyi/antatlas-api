# Pre-deploy checklist (L3)

Run through this list **before** shipping AntAtlas to a production host.
Pair with `docs/runbooks/clerk-setup.md` for the Clerk-specific steps.

## ⚠️ Critical warnings — read first

### `ENCRYPTION_KEY` rotation is irreversible

From the project root `CLAUDE.md`:
> Changing `ENCRYPTION_KEY` breaks all stored OAuth tokens

This key encrypts every GitHub + Confluence access token in
`encryption_at_rest`. If you rotate it after customers connect their
integrations, those tokens become unreadable and every customer has
to reconnect. **Generate ONCE per environment and never rotate.**

```sh
# Generate a fresh 32-byte hex key
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Clerk Development vs Production keys

`pk_test_…` / `sk_test_…` are Clerk Development keys and only work
against your Clerk Development instance. Production needs a separate
Clerk instance with `pk_live_…` / `sk_live_…`. **Do not paste test
keys into a prod env** — Clerk will accept them but every customer
session is in the wrong instance and webhooks won't fire.

See `docs/runbooks/clerk-setup.md` §2a for the prod-instance setup.

### `ENABLE_LOCAL_POLLING_FALLBACK` must be OFF

The worker has a dev-only fallback that re-enqueues `INGEST_REPOS`
every 60s when GitHub webhooks can't reach localhost. **Must be OFF
in production** — otherwise every connected repo gets a full re-sync
every minute, hammering GitHub and your DB.

---

## Required env vars — `antatlas-api`

Source: `antatlas-api/.env.example` plus what runtime code reads. Mark
each with ✅ when set on the prod host.

### Server

| Var | Prod value | Notes |
|---|---|---|
| `PORT` | host-assigned (Fly uses `8080`) | Don't hard-code |
| `NODE_ENV` | `production` | Disables pino-pretty, enables prod log format |
| `API_BASE_URL` | `https://api.antatlas.com` (your URL) | Used in OAuth redirect URLs |
| `FRONTEND_URL` | `https://app.antatlas.com` (your URL) | CORS + email links |

### Database + Redis

| Var | Notes |
|---|---|
| `DATABASE_URL` | Production Postgres connection string. Fly Postgres or external (Supabase, Neon, RDS). Must run `pnpm db:migrate deploy` against this before first boot. |
| `SHADOW_DATABASE_URL` | Only needed if you run `prisma migrate dev` against prod (you shouldn't). Skip in pure prod. |
| `REDIS_HOST` + `REDIS_PORT` | OR `REDIS_URL`. BullMQ requires it for the worker. Fly Redis, Upstash, Redis Cloud all work. |

### Clerk (Production instance)

| Var | Format | Where it comes from |
|---|---|---|
| `CLERK_PUBLISHABLE_KEY` | `pk_live_…` | Clerk dashboard → **Production** → Configure → API Keys |
| `CLERK_SECRET_KEY` | `sk_live_…` | Same page as above |
| `CLERK_WEBHOOK_SECRET` | `whsec_…` | After registering the webhook endpoint in **Production** Clerk → Configure → Webhooks |

If `CLERK_WEBHOOK_SECRET` is absent, the webhook route returns 503 by
design (`packages/api/src/routes/clerkWebhook.ts:84-86`) — surfaces
misconfig in Clerk's delivery dashboard immediately.

### GitHub App

| Var | Notes |
|---|---|
| `GITHUB_APP_ID` | Integer; from GitHub App settings |
| `GITHUB_APP_NAME` | URL slug (e.g. `antatlas`) |
| `GITHUB_APP_PRIVATE_KEY` | RSA PEM. Use `\n` escapes when storing in env (`-----BEGIN…\n…\n-----END…`). Some hosts (Fly) prefer base64-then-decode-at-runtime — adapt accordingly. |
| `GITHUB_CLIENT_ID` | OAuth client id (`Iv23li…`) |
| `GITHUB_CLIENT_SECRET` | OAuth secret |
| `GITHUB_WEBHOOK_SECRET` | HMAC secret for inbound webhooks |

**Update the GitHub App's callback URL** in the GitHub App settings:
- Callback URL: `https://api.antatlas.com/api/v1/github/callback`
- Setup URL: `https://app.antatlas.com/onboarding`
- Webhook URL: `https://api.antatlas.com/api/v1/webhooks/github`

### Confluence OAuth

| Var | Notes |
|---|---|
| `CONFLUENCE_CLIENT_ID` | From Atlassian Developer Console |
| `CONFLUENCE_CLIENT_SECRET` | Same |
| `CONFLUENCE_CALLBACK_URL` | **Must match** what's registered in Atlassian Developer Console. For prod: `https://api.antatlas.com/api/v1/confluence/callback` |

### LLM

| Var | Notes |
|---|---|
| `ANTHROPIC_API_KEY` | Production key — separate quota from dev. Without this the drafter abstains. |

### Encryption

| Var | Notes |
|---|---|
| `ENCRYPTION_KEY` | 32-byte hex (64 chars). **One-shot generate, never rotate.** See critical warnings above. |

### Optional / advanced

| Var | Default | Notes |
|---|---|---|
| `SLACK_WEBHOOK_URL` | unset | Per-org webhooks configured via Settings UI; this global is only for ops alerts. Leave blank in prod. |
| `RETENTION_DRY_RUN` | `false` | Set to `true` during the cutover window if you want the retention reaper to log what it WOULD delete without actually deleting. Flip back to `false` after a clean dry-run. |
| `OPS_SLACK_WEBHOOK_URL` | unset | Engineer-facing Slack for retention-sweep summaries. Distinct from per-org Slack. |
| `ENABLE_LOCAL_POLLING_FALLBACK` | `false` | **Must stay false in prod.** See critical warnings. |
| `LOCAL_POLLING_INTERVAL_SECONDS` | `60` | Ignored unless polling fallback is on. |

---

## Required env vars — `antatlas-app`

Source: `grep import.meta.env src/` across the React app.

| Var | Prod value | Notes |
|---|---|---|
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_live_…` | Same value as backend's `CLERK_PUBLISHABLE_KEY` |
| `VITE_API_URL` | `https://api.antatlas.com` | Used by `src/lib/api.ts:8` to call the backend |
| `VITE_API_BASE_URL` | same | Read by `SettingsPage.tsx:760` for the Confluence webhook setup helper |
| `VITE_SHOW_PLACEHOLDER_NAV` | `false` or absent | Set `true` only to expose beta surfaces (Architecture, Feature trails, Limitations) — keep OFF for first customer |
| `VITE_USE_MOCK_FRESHNESS` | absent | Demo-only; must NOT be set in prod (would serve mock fixtures) |

Frontend env vars are **bundled at build time** — there's no runtime
override. If you change a `VITE_*` value, you have to re-build and
re-deploy the frontend.

---

## Database migration step

Production Postgres must have the schema applied:

```sh
# From antatlas-api with DATABASE_URL pointing at prod
pnpm --filter @antatlas/shared exec prisma migrate deploy
```

`migrate deploy` (not `migrate dev`) is the prod-safe variant — it
applies pending migrations without prompting and refuses to run if
the schema would drift.

Before deploy, verify locally that the migration set is clean:

```sh
pnpm --filter @antatlas/shared exec prisma migrate status
```

Output should say "Database schema is up to date!"

---

## External service config checklist

Each of these must point at the production API/app URLs **before** the
first customer signs up. Mistakes here break OAuth in ways that don't
surface until a real callback fires.

### Clerk (Production instance)

- ✅ Created Production instance in Clerk dashboard (not Development)
- ✅ Organizations toggle: **ON**
- ✅ Membership policy: **optional** (per ADR-001 — AntAtlas owns the org table; do not force Clerk membership)
- ✅ Personal accounts: **enabled**
- ✅ Webhook endpoint registered: `https://api.antatlas.com/api/v1/webhooks/clerk`
- ✅ Subscribed events: `organizationMembership.{created,updated,deleted}` only
- ✅ Signing secret copied to `CLERK_WEBHOOK_SECRET`

### GitHub App

- ✅ Callback URL: `https://api.antatlas.com/api/v1/github/callback`
- ✅ Setup URL: `https://app.antatlas.com/onboarding`
- ✅ Webhook URL: `https://api.antatlas.com/api/v1/webhooks/github`
- ✅ Webhook secret in `GITHUB_WEBHOOK_SECRET`
- ✅ Required permissions: contents (read), metadata (read), pull requests (read), webhooks
- ✅ Subscribe to events: push, pull_request

### Atlassian / Confluence

- ✅ OAuth app callback URL: `https://api.antatlas.com/api/v1/confluence/callback`
- ✅ Scopes: `read:confluence-content.all`, `write:confluence-content`, `read:me`, `offline_access`
- ✅ Webhook URL (per-org via Settings UI): `https://api.antatlas.com/api/v1/webhooks/confluence`

---

## Build verification (pre-deploy)

```sh
# antatlas-api
pnpm typecheck    # all packages
pnpm test         # 855+ tests across app+api
pnpm build        # produces dist/ for api + worker

# antatlas-app
pnpm typecheck    # tsc --noEmit
pnpm test         # vitest run
pnpm build        # produces dist/ for SPA
```

All four `pnpm build` invocations must succeed against the production
`.env` values **before** you push the deploy.

---

## Post-deploy verification

```sh
# Health check responds 200
curl -sS https://api.antatlas.com/api/v1/health
# Expected: {"ok":true,...}

# Clerk webhook receiver responds (will 503 until CLERK_WEBHOOK_SECRET is set)
curl -sS -X POST https://api.antatlas.com/api/v1/webhooks/clerk
# Expected: 503 {"error":"clerk_webhook_not_configured"} before secret is set;
#           400 after secret is set + Clerk dashboard "Send Example" → delivery shows 200
```

Then run `docs/runbooks/multi-user-smoke-test.md` end-to-end against the
deployed URLs. All 10 steps must pass before the first customer is
invited.

---

## Two processes, not one

Don't deploy `antatlas-api` as a single process. The repo ships **two**
runtime entrypoints that must both be running:

- `packages/api/dist/index.js` — Fastify HTTP server
- `packages/worker/dist/index.js` — BullMQ worker

If you only deploy the API, every job (sync, drafter, write-back,
retention sweep) queues forever and never runs. The customer-facing
symptom is "dashboard says synced 0s ago" forever.

Recommended deploy shape on Fly.io:

```toml
# fly.toml — two processes from one image
[processes]
  api = "node packages/api/dist/index.js"
  worker = "node packages/worker/dist/index.js"

[[services]]
  processes = ["api"]
  internal_port = 8080
  # ...
```

Equivalent on other hosts: two services / two dynos / two containers
from the same build.

---

## Sign-off

When every checkbox above is green, the deploy is safe to ship to the
first customer. Update `tasks/multi-user-pilot-deploy-log.md` with the
date + git sha so the next deploy has a clear baseline.
