# ADR-001: AntAtlas is source of truth; doc platforms are rendering targets

**Status:** Accepted
**Date:** 2026-05-26
**Decision driver:** Pilot customer (16+ team) + roadmap to support multiple doc providers (Confluence, Notion, Google Docs, GitBook, AntAtlas-native)

---

## Context

AntAtlas integrates with Confluence today and syncs proposal approvals back to it. The naive architecture treated Confluence as the central system: per-user Confluence OAuth would make every Approver's identity show up in Confluence's audit log natively ("edited by Bob").

Founder declared intent to support **multiple doc providers**:
- Confluence (today)
- Notion, Google Docs, GitBook (planned)
- AntAtlas-native doc hosting (future product surface)

Coupling role-model to Confluence-specific OAuth schemes blocks the multi-provider roadmap:
- Each Approver would need a separate OAuth per provider (N flows per user)
- Notion's auth differs from Confluence's (page-level permissions vs. space-level)
- AntAtlas-native docs have no external OAuth at all

---

## Decision

**AntAtlas is the source of truth for "who approved what."** Doc providers (Confluence, Notion, etc.) are rendering targets.

### Specifics

1. **Attribution source-of-truth lives in AntAtlas DB**, not provider audit logs:
   - `DocUpdateProposal.appliedByClerkUserId` + `OrgAuditEvent` rows are authoritative
   - Provider audit logs are secondary; they show the service account that performed the API write

2. **`DocProvider` interface** abstracts every write target:
   ```typescript
   interface DocProvider {
     readonly name: "confluence" | "notion" | "gdocs" | "gitbook" | "antatlas-native";
     getContent(docId: string): Promise<{ body: string; version: number; lastModified: Date }>;
     write(args: {
       docId: string;
       body: string;
       expectedVersion?: number;
       attribution: AttributionFooter;
     }): Promise<WriteResult>;
     getDocUrl(docId: string): string;
   }
   ```

3. **Attribution rendered as a footer** in every provider's doc body:
   ```
   ---
   Updated via AntAtlas. Approved by Bob Johnson on 2026-05-26.
   [View in AntAtlas →]
   ```
   Each provider renders this in its native syntax (XHTML for Confluence, Markdown for Notion/GitBook, structured block for AntAtlas-native).

4. **Org-level connector token, not per-user OAuth.** One Confluence OAuth per AntAtlas org (the connector). All writes use this token. Connector identity surfaced in Settings UI so off-boarding risk is visible.

---

## Consequences

### Positive

- **Provider-agnostic role model.** Owner/Approver/Viewer means the same thing whether docs live in Confluence, Notion, or AntAtlas-native.
- **Each Approver does ONE OAuth (to AntAtlas via Clerk), not N OAuths.** UX consistent across providers.
- **Adding a new provider is ~5 days, not ~3 weeks.** New provider implements `DocProvider`; nothing changes in role logic, attribution model, or audit.
- **AntAtlas audit log becomes the SOC2/compliance export target.** Auditors look at `/api/v1/audit/events` instead of N separate provider exports.
- **Footer pattern is consistent across providers** — same UX for every doc.

### Negative

- **Confluence's "edited by" field is misleading** — it shows the connector account (e.g., "Alice Smith") not the actual approver. Customer team must learn that AntAtlas's audit log is the source of truth, not Confluence's.
- **Connector token failure breaks all writes for the org.** If Alice (who connected) leaves and her Confluence access is revoked, writes fail until a new Owner re-OAuths. Mitigation: A6 (already shipped) surfaces "Connected by Alice — last refreshed 30d ago" so the customer can detect staleness proactively.
- **SOC2 narrative requires explanation.** Auditors expecting native Confluence audit attribution will need a short story: "AntAtlas is the system-of-record for doc-update decisions; Confluence is the rendering target." Compliance officer must accept this framing.

### Neutral

- Champions become more important. The "Champion-of-X owns these docs" concept is provider-agnostic and stable; expect it to be the canonical service-ownership concept regardless of where docs live. See `tasks/multi-provider-roadmap.md` for downstream impact.

---

## Alternatives rejected

### Alternative A: Per-user Confluence OAuth (rejected)
**Why rejected:** Tightly couples to Confluence. Each new provider would force re-OAuth for every Approver. Doesn't scale to N providers. UX nightmare.

### Alternative B: Footer + provider-agnostic from day 1, but no abstraction (rejected)
**Why rejected:** Looks the same on the surface, but the absence of `DocProvider` interface means the second provider (Notion) requires touching every write site (worker job, retry logic, error handling). The interface is the architecture; without it, refactor cost compounds.

---

## Compliance / Trust impact

| Question | Old (Confluence-centric) | New (AntAtlas source-of-truth) |
|----------|--------------------------|-------------------------------|
| "Who approved this doc edit?" | Confluence audit | `OrgAuditEvent` + `DocUpdateProposal.appliedBy*` |
| "Show me all approvals by user X in Q1" | Confluence audit export | `GET /api/v1/audit/events?actionPrefix=proposal.&since=...` |
| "Why does Confluence show Alice if Bob approved?" | (broken; per-user OAuth would fix) | "Alice is the org connector. AntAtlas tracks the real approver. See AntAtlas audit log." |
| "What happens if Alice leaves?" | Bob's writes keep working (separate token) | Bob's writes break until new Owner re-OAuths. Mitigation: A6 surfaces connector age. |

---

## Implementation

See `tasks/multi-provider-roadmap.md` for the sequenced plan. Headline:
- Phase 3 of Tier B implements `DocProvider` interface + Confluence adapter + `AttributionFooter` renderer (~2 days)
- Adding Notion/GDocs/GitBook later = ~5 days each
- AntAtlas-native is a separate product feature (out of scope for this ADR)

---

## References
- Existing Confluence write path: `packages/worker/src/jobs/writeProposalDraftToConfluence.ts`
- Attribution surfaces: A5 (proposal `appliedByClerkUserId`), B1 (Clerk display-name resolver), B2 (audit read endpoint)
- Connector identity: A4 (`connectedByClerkUserId` columns), A6 (Settings UI)
