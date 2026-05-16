# Settings — Advanced section panel chrome audit

**Status:** Deferred. Triggered only by a second dogfooding complaint.

**Effort:** M (~1 day, touches 3 render branches per panel).

---

## Context

Dogfooding on 2026-05-16 flagged the Advanced settings section's
"container-in-container" look. Root cause: the outer collapsible
section in `SettingsPage.tsx` was a bordered card AND the two child
panels (`FreshnessTuningPanel`, `RetentionPanel`) each render their
own full-card chrome via `<section className="rounded-lg border ...">`.

The fix that shipped (same session) stripped the OUTER card chrome —
the toggle is now a flat divider row, and the two panels render as
sibling cards in the natural page stack. This eliminated the
double-card optical noise the user called out.

What remains as a **maybe** is whether the two panels deserve their
full standalone card chrome at all when they're presented as a
related pair under one disclosure. Today both panels render with:

- `<section className="rounded-lg border border-border bg-card">`
- A `border-b` header bar with its own `h2` + description
- Body content with its own `px-4 py-4` padding

If the dogfooding complaint recurs as "Freshness tuning and Data
retention should feel like ONE settings group, not two unrelated
cards" — this ticket converts both panels to a `variant="bare"` or
`embedded` mode that drops the section/border/header and renders
just the body.

---

## Why deferred

The shipped fix (flat toggle + sibling cards) restored the page's
vertical rhythm. The two panels now look like every other card on
the page. Reading them as a pair under the "ADVANCED SETTINGS"
divider is enough visual grouping. Refactoring 3 render branches
per panel (loading / error / ready, at `FreshnessTuningPanel.tsx`
line 77, 94, 148 and `RetentionPanel.tsx` line 82, 99, 153) is M
effort for marginal polish — only worth it if a real user says it.

---

## Implementation sketch (if triggered)

**Files:**
- `antatlas-app/src/components/settings/FreshnessTuningPanel.tsx`
- `antatlas-app/src/components/settings/RetentionPanel.tsx`
- `antatlas-app/src/pages/SettingsPage.tsx` (call site)

**Changes:**
1. Add optional `variant?: "card" | "bare"` prop to each panel,
   defaulting to `"card"` so non-SettingsPage call sites are
   unaffected.
2. When `variant === "bare"`, render `<div>` instead of `<section>`,
   drop the outer border + `bg-card`, demote `h2` → `h3`, halve the
   padding.
3. In `SettingsPage.tsx`, pass `variant="bare"` to both panels when
   rendered inside the Advanced disclosure. Wrap them together in a
   single `<section className="rounded-lg border ...">` card so the
   pair renders as one visual block with two stacked subsections
   separated by `border-t`.

**Acceptance:**
- Visual: the Advanced expand reveals ONE card containing two clearly
  delimited subsections, not two independent cards.
- Other call sites of `FreshnessTuningPanel` / `RetentionPanel` (if
  any exist outside SettingsPage) still render with full card chrome.
- `pnpm test -- SettingsPage` + each panel's existing tests stay
  green; new render-variant tests cover the `bare` branch.

---

## Already shipped (for grep)

- ✅ Stripped outer card chrome from the Advanced settings
  disclosure — `SettingsPage.tsx`, ~2026-05-16.
- ✅ Toggle restyled as a flat uppercase divider row (not a
  card-shaped section header).
- ✅ `grid-rows-[0fr]/[1fr]` smooth height transition preserved;
  toggle + collapsed-grid wrapped in a single `<div>` so the page's
  `space-y-5` doesn't add a phantom gap when collapsed.
