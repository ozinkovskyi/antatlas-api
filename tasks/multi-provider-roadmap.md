# Multi-provider doc adapters — roadmap

Status: Confluence shipped (today). Notion / GDocs / GitBook / AntAtlas-native — deferred until customer demand. Architecture (ADR-001) keeps the cost ~5 days per new provider.

---

## Current state

| Provider | Status | Adapter location |
|----------|--------|------------------|
| **Confluence** | ✅ shipped | `packages/worker/src/jobs/writeProposalDraftToConfluence.ts` + `packages/api/src/routes/confluence.ts` |
| **Notion** | ❌ deferred | — |
| **Google Docs** | ❌ deferred | — |
| **GitBook** | ❌ deferred | — |
| **AntAtlas-native** | 📅 future product surface | — |

---

## `DocProvider` interface (target after Phase 3 of Tier B)

```typescript
// packages/shared/src/docProviders/types.ts

export interface DocProvider {
  readonly name: "confluence" | "notion" | "gdocs" | "gitbook" | "antatlas-native";

  /** Read current content + version of a doc by external id. */
  getContent(docId: string, auth: ProviderAuth): Promise<{
    body: string;         // provider-native (XHTML for Confluence, Markdown for Notion/etc.)
    version: number;      // optimistic concurrency token
    lastModified: Date;
    title: string;
    pageStatus: "current" | "archived" | "trashed";
  }>;

  /** Write new content. ALL providers must render the attribution footer. */
  write(args: {
    docId: string;
    body: string;
    expectedVersion?: number;       // for optimistic concurrency
    attribution: AttributionFooter; // mandatory
    auth: ProviderAuth;
  }): Promise<WriteResult>;

  /** Canonical URL for "Open in <provider>" link. */
  getDocUrl(docId: string, auth: ProviderAuth): string;
}

export interface AttributionFooter {
  approverDisplayName: string;
  approverClerkUserId: string;
  approvedAt: Date;
  antatlasProposalUrl: string;     // back-link to the proposal in AntAtlas
}

export type WriteResult =
  | { kind: "ok"; newVersion: number; webUrl: string }
  | { kind: "version-conflict"; observedVersion: number }
  | { kind: "target-deleted" }
  | { kind: "target-state-blocked"; reason: string }
  | { kind: "auth-failed"; statusCode: number }
  | { kind: "rate-limited" }
  | { kind: "validation-failed"; statusCode: number; body: string };

export interface ProviderAuth {
  orgId: string;
  // Provider-specific opaque blob (OAuth tokens, API keys, etc.).
  // Stored encrypted on the per-provider Connection table.
  credentials: unknown;
}
```

### Footer rendering (per provider)

| Provider | Footer syntax |
|----------|--------------|
| Confluence | XHTML — trailing `<hr/><p><em>Updated via AntAtlas…</em></p>` |
| Notion | Markdown block — `---\n> Updated via AntAtlas. Approved by Bob on 2026-05-26. [View in AntAtlas](…)` |
| GitBook | Markdown — same as Notion |
| Google Docs | Heading + paragraph using Docs API requests |
| AntAtlas-native | Structured block (JSON) — separate `attribution` field on the doc record, rendered in UI |

---

## Triggers — when to implement each

Don't preemptively build. Wait for these signals.

### Notion adapter

**Trigger:**
- A customer in discovery call says "our docs are in Notion"
- Deal size ≥ $20K ARR or pilot conversion threshold met
- Customer's docs are 80%+ in Notion (not just a few pages)

**Scope (~5 days):**
- New `NotionDocProvider` class implementing the interface
- Notion OAuth flow + API key support (Notion has both)
- New `notion_connections` table mirroring `confluence_connections`
- Adapter for Notion's blocks-based content model → flat body for AntAtlas
- Footer rendering as a final Markdown block
- Settings UI: "Notion connection" card alongside Confluence
- Integration tests against Notion sandbox

**Risks:**
- Notion's content model is block-based (not flat HTML). AntAtlas's drafter produces XHTML today — need to either:
  - (a) teach the drafter to emit Markdown for Notion targets, or
  - (b) convert XHTML → Markdown blocks in the adapter
  - **(b) is cheaper for the pilot**; (a) is the long-term play.
- Notion's optimistic concurrency story is weak (no native `version` field) — need to use `last_edited_time` as a soft check.

### Google Docs adapter

**Trigger:**
- Customer's docs are in Google Workspace
- Compliance: customer prefers Google's audit log over Confluence's

**Scope (~5 days):**
- Google OAuth flow (already need it for SAML if Enterprise path goes Workspace)
- Docs API integration (different from Drive API)
- Footer = additional paragraph via batchUpdate requests
- Plain text body, not XHTML — significant content-model translation

**Risks:**
- Docs API rate limits are aggressive (~60 reads/min/user)
- "Real-time edits" in Google Docs can conflict with AntAtlas writes — need conservative optimistic-locking via doc revision IDs

### GitBook adapter

**Trigger:**
- Customer hosts docs in GitBook (developer-tooling companies, dev-first products)

**Scope (~3 days — simpler than Notion/GDocs):**
- GitBook has a clean REST API and Markdown-native
- Token-based auth (no OAuth dance)
- Footer = trailing Markdown block
- Optimistic concurrency via `ETag` headers (cleanest of all providers)

### AntAtlas-native docs

**Trigger:**
- Product roadmap decision (separate from RBAC work)

**Scope:**
- New product feature, beyond multi-user/RBAC scope
- Acts as a `DocProvider` like any other, so RBAC + attribution all just work
- Out of scope for this roadmap file

---

## What stays platform-agnostic (no rework when adding providers)

These are already shipped or planned in Tier A/B; adding a new provider should not require changes:

- ✅ **Role model** (Owner/Approver/Viewer) — provider-agnostic by design (ADR-001)
- ✅ **Audit log** (`OrgAuditEvent`, A7) — provider-agnostic
- ✅ **Attribution columns** on `DocUpdateProposal` (A5: `appliedByClerkUserId`) — provider-agnostic
- ✅ **Champion ownership model** (A1 + B8 FK + planned enforceable B18) — provider-agnostic; Champion-of-X owns docs wherever they're hosted
- ✅ **Drafter output** (`DocUpdateProposal.draftBody`) — currently XHTML; refactor to provider-native syntax when 2nd provider added
- ✅ **Approver gating** (B10 `requireRole`) — provider-agnostic
- ✅ **Optimistic locking on proposals** (B12) — provider-agnostic at the AntAtlas level; per-provider concurrency uses provider-native version tokens

---

## What needs change with each new provider (~5 days budget per)

- New connection table + OAuth/auth flow
- New `DocProvider` implementation
- Settings UI integration card
- Drafter output adapter (XHTML → provider syntax, if not Markdown)
- Integration tests
- Onboarding doc for customer

---

## Decision log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-05-26 | Build `DocProvider` abstraction in Tier B Phase 3 | Customer roadmap requires multi-provider. Interface design is ~2 days; without it, adding Notion later is ~3 weeks. |
| 2026-05-26 | Footer attribution pattern, not provider-native | Provider-agnostic; works for Confluence, Notion, GitBook uniformly. AntAtlas DB is the source of truth (ADR-001). |
| 2026-05-26 | Defer Notion/GDocs/GitBook adapters until customer demand | No demand signal yet. Architecture is ready when triggered. |
