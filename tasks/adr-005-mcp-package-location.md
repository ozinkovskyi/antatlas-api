# ADR-005: MCP server lives as `packages/mcp` in the `antatlas-api` monorepo

**Status:** Accepted
**Date:** 2026-06-07
**Decision driver:** Launching the AntAtlas MCP server (exposes docs to customer AI tools — Cursor, Claude Code, Windsurf) as the strategic wedge unlocking the $390→$990 pricing trajectory per `project_pricing_investigation_2026_06`. ATL-017 scaffold is the next P1 work item; the package location must be settled before the first commit.

---

## Context

The Model Context Protocol (MCP) server is a new long-running process that:

- Speaks JSON-RPC over **HTTP/SSE + stdio** (not REST/JSON like the existing API)
- Authenticates with **per-org Personal Access Tokens** (not Clerk sessions)
- Serves **AI tools as clients** — input is untrusted hostile prompts, not browser-typed forms
- Is **read-only by design** in MVP (no mutations, no webhooks)
- Has a different scaling profile: read-heavy, horizontally scalable independent of the write-heavy webhook surface

It shares ~95% of its business logic with the existing API: doc retrieval, freshness state, multi-tenancy plumbing, Prisma client, Zod schemas, encryption, structured logging, error taxonomy.

Three placement options exist:

1. **Bake into `packages/api`** — add MCP transport + tool router into the existing Fastify app
2. **New top-level repo `antatlas-mcp`** — entirely separate codebase
3. **New `packages/mcp` in `antatlas-api` monorepo** — sibling to `api/` and `worker/`, shares `packages/shared`

This decision must be settled before ATL-017 (MCP scaffold) starts. Path-of-least-regret matters because the deployment topology and the import boundaries are decided here, and changing either later is a rewrite, not a refactor.

---

## Decision

**Create `packages/mcp` as a sibling to `packages/api` and `packages/worker` inside the `antatlas-api` monorepo.** Separate Node process (port 3002), separate Dockerfile, separate deploy. Shares `packages/shared` for all business logic, schemas, Prisma client, and constants.

### Specifics

1. **Workspace layout:**

   ```
   antatlas-api/
   ├── packages/
   │   ├── api/      (Fastify, port 3001, Clerk session)
   │   ├── worker/   (BullMQ consumer, no port)
   │   ├── mcp/      ← NEW. HTTP/SSE + stdio, port 3002, PAT auth
   │   └── shared/   (Prisma client, Zod, business logic, errors, constants)
   ```

2. **HTTP framework freedom.** `packages/api` uses Fastify; `packages/mcp` MAY use Hono, native `http`, or whichever framework the MCP SDK fits best. No consistency-theater requirement to pick Fastify just because the other process uses it.

3. **Shared via `@antatlas/shared` import (no cross-package reaches).** MCP imports business logic from `packages/shared` only. MCP never imports from `packages/api` or `packages/worker`. The reverse is also true: `api` and `worker` never import from `mcp`. The dependency graph is a star, not a mesh.

4. **Separate deployable.** Independent Dockerfile, independent `pnpm --filter @antatlas/mcp build`, independent process lifecycle. Crashes, restarts, scaling, and rolling deploys are per-process. They are NOT bundled into one container with multiple entry points.

5. **Shared data plane:**
   - Same Postgres database. Multi-tenancy enforced by Postgres RLS per ADR-pending [[ATL-022-story-postgres-rls-rollout]] — every process (`api`, `worker`, `mcp`) sets `SET LOCAL app.org_id = '<uuid>'` per request.
   - Same Redis instance. Separate keyspaces: BullMQ uses `bull:*`, MCP cache uses `mcp:org:<orgId>:*`.

6. **Wildcard subdomain at the load-balancer edge.** `*.mcp.antatlas.dev` → single MCP cluster. Subdomain → orgId resolution happens in MCP middleware, not in DNS. This is a deployment detail, not a code detail — captured here so the package boundary stays clean.

7. **MCP-owned tables (new):**
   - `PersonalAccessToken` — created by ATL-018, written by `api`, read by `mcp`
   - `McpUsageEvent` — created by ATL-019, append-only, owned and written by `mcp`

---

## Consequences

### Positive

- **Zero duplication of business logic.** Matching, freshness, drafter utilities all live in `packages/shared`; adding MCP does not fork them. Closes the "two repos drifting" failure mode before it can start.
- **Single Prisma schema, single migration history.** Every process opens the same database, runs against the same generated client. No version-skew runtime errors.
- **Type safety across the boundary.** Same Zod schemas in `packages/shared/src/schemas/` define MCP tool input shapes, API request bodies, and job payloads. A breaking schema change fails the build in all three packages simultaneously — discovered in CI, not in production. Aligns with `feedback_type_safety_boundaries`.
- **Independent scaling.** MCP can autoscale to 8 pods while the API stays at 2. Process-level isolation means an MCP CPU spike doesn't degrade dashboard latency.
- **Independent threat model.** Untrusted hostile prompts hit `mcp` only. PAT-auth logic, rate limiting, and audit logging for cross-tenant probes live in MCP — they never touch the dashboard codepath.
- **Operational surface stays small.** One git repo, one CI pipeline, one Prisma migration runner, one image registry. Solo founder operations.

### Negative

- **Monorepo build times grow.** Adding a third package means more code to typecheck and lint per CI run. Mitigation: per-package `pnpm` build commands; CI matrix splits per package.
- **`packages/shared` becomes a bottleneck.** A breaking change there forces all three packages to update in lockstep. This is the same trade-off `api` + `worker` already accepted; adding `mcp` does not change the shape, only the cardinality.
- **MCP shipping is coupled to monorepo health.** If the `api` package has a compile error blocking CI, MCP deploys may stall too unless the CI matrix is configured per-package. Required: per-package CI lanes, not one monolithic pipeline gate.
- **No physical separation for compliance.** A future SOC2/HIPAA customer who demands "data plane physically separate from doc-platform integration code" would not be served by this layout. Mitigation: the Enterprise-self-host topology (`packages/mcp` containerized standalone, customer runs it in their VPC) is already in the system design and satisfies that requirement without code-level changes.

### Neutral

- **HTTP framework choice can diverge.** `api` is Fastify; `mcp` may end up Hono or native `http` depending on which fits the official MCP SDK best. This is deliberately allowed. It will look inconsistent to a casual reader; it isn't, because the choice is driven by transport requirements, not stylistic preference.
- **Wildcard subdomain (`*.mcp.antatlas.dev`) introduces DNS-01 cert renewal as a new ops surface.** Tracked as part of ATL-017 scaffold work, not this decision.

---

## Alternatives rejected

### Alternative A: Bake MCP transport into existing `packages/api` (rejected)

**Why rejected:** Five conflicts between API and MCP that would each need a special case inside the same Fastify app:

| Aspect | api | mcp |
|---|---|---|
| Transport | REST/JSON | MCP SSE + stdio JSON-RPC |
| Auth | Clerk JWT session | PAT (Bearer header) |
| Threat model | dashboard users | untrusted AI prompts (hostile) |
| Scaling | mixed write+read | read-heavy, horizontal |
| Telemetry | per-route latency | per-tool call + token savings |

Collapsing these into one process means a single rate limiter trying to cover two unrelated workloads, a single auth middleware branching on transport type, a single observability shape that fits neither well. The first incident where an MCP probe spike degrades dashboard latency would force a split anyway — better to start split.

### Alternative B: Separate top-level repo `antatlas-mcp` (rejected)

**Why rejected:** Forces duplication of:
- `packages/shared` (matching, freshness, drafter utilities)
- Prisma schema + generated client
- Zod schemas at process/trust boundaries
- Error taxonomy and structured logging conventions

The duplication is not a one-time copy; it is a recurring tax on every schema change, every business-logic update, every Prisma migration. The "we'll keep them in sync manually" approach has a known failure mode (the two-repos-drifting antipattern) that solo-founder operations cannot afford. No customer or technical benefit offsets this cost: customers do not see repo boundaries, and the threat-model isolation that matters is at the process boundary, not the repo boundary.

### Alternative C: Separate monorepo with `packages/shared` linked as a git submodule or npm dependency (rejected)

**Why rejected:** Worst of both worlds. Operationally as expensive as Alternative B (two CI pipelines, two image registries) without the clean separation. Submodule UX is famously bad for non-power-users; npm dependency means publishing `@antatlas/shared` to a registry just for internal use. No upside.

---

## Compliance / Trust impact

| Question | This decision (sibling package) | Alt B (separate repo) |
|---|---|---|
| "Can we ensure schema/client versions are aligned across processes?" | Yes — `pnpm` workspace guarantees it | Manual; will drift |
| "Can we audit the same `OrgAuditEvent` rows from MCP and API?" | Yes — same Postgres, same Prisma client | Yes, but with duplicated Prisma client |
| "Can MCP be deployed by a customer in their VPC without exposing AntAtlas's API code?" | Yes — `packages/mcp` containerized standalone; customer never sees `packages/api` source | Yes |
| "Where does cross-tenant audit logging live?" | `packages/shared/src/audit/` — single implementation, used by all three processes | Two implementations to keep in sync |

---

## Implementation

ATL-017 (`packages/mcp` scaffold) implements this decision. Specifically:

1. `pnpm` workspace gets a new `packages/mcp` entry
2. `package.json` declares `@antatlas/shared` as a workspace dependency
3. Dockerfile for `mcp` is a sibling to existing api/worker Dockerfiles
4. Health-check endpoint (`/healthz`) lands without any tools — proves the process boundary works end-to-end
5. CI pipeline grows a per-package matrix so MCP builds independently of API/worker

ATL-018 (PAT auth) implements the auth model. ATL-022 (Postgres RLS) implements the defense-in-depth layer that lets MCP's untrusted-prompt input surface fail closed at the DB level.

---

## References

- System design: `~/Obsidian/antatlas/architecture/project_mcp_server_system_design.md`
- App connections diagram: `~/Obsidian/antatlas/architecture/project_mcp_connections_diagram.md`
- Pricing trajectory unlock: `~/Obsidian/antatlas/gtm/project_pricing_investigation_2026_06.md` §6
- Type-safety boundary rule: `~/Obsidian/antatlas/process/feedback_type_safety_boundaries.md`
- Multi-tenancy rule: `~/Obsidian/antatlas/process/feedback_multi_tenancy_invariants.md`
- Backlog stories: ATL-017 (scaffold) · ATL-018 (PAT auth) · ATL-019 (core tools) · ATL-020 (cache invalidation) · ATL-021 (onboarding) · ATL-022 (Postgres RLS)
