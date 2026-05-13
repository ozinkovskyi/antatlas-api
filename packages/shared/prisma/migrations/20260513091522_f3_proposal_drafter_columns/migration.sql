-- F3 (A1) — drafter + write-back schema extensions.
--
-- Single migration bundling four logical changes per the plan:
--   1. DocProposalStatus enum: add `applying`, `superseded`
--   2. DocUpdateProposal: 10 new fields (drafter state + apply state)
--      + dismissedCategory for structured reject UX (E3)
--   3. OrganizationSettings: docBodyToLLM consent flag + drafterTokenBudgetPerHour
--
-- Allow-list entry for `draftBody` is added to
-- packages/shared/src/__tests__/schemaForbiddenColumns.test.ts in the same PR.
--
-- Reason these belong in one migration: they're co-dependent at runtime
-- (the drafter writes draftBody only after checking docBodyToLLM; the
-- API approve endpoint flips status to `applying` only when draftBody
-- is set). Splitting would create code-DB-version mismatches.
--
-- See memory/project_impact_feature_system_design.md §4 for the field
-- groupings and trust-gate matrix.

-- ============================================================================
-- 1. DocProposalStatus enum extensions.
-- ============================================================================
-- ALTER TYPE ... ADD VALUE cannot run in the same transaction as DML using
-- the new value, so add the values first.
ALTER TYPE "DocProposalStatus" ADD VALUE IF NOT EXISTS 'applying' AFTER 'applied';
ALTER TYPE "DocProposalStatus" ADD VALUE IF NOT EXISTS 'superseded' AFTER 'applying';

-- ============================================================================
-- 2. DocUpdateProposal — drafter state + apply state + reject category.
-- ============================================================================
ALTER TABLE "doc_update_proposals"
  -- F3 drafter state
  ADD COLUMN "draftBody"         TEXT,
  ADD COLUMN "draftBodyHash"     TEXT,
  ADD COLUMN "draftedAt"         TIMESTAMP(3),
  ADD COLUMN "draftSignalIds"    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "draftEventIds"     TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "draftModel"        TEXT,
  ADD COLUMN "draftError"        TEXT,

  -- F3 apply state
  ADD COLUMN "applyingAt"           TIMESTAMP(3),
  ADD COLUMN "appliedAt"            TIMESTAMP(3),
  ADD COLUMN "confluenceDraftLink"  TEXT,
  ADD COLUMN "applyError"           TEXT,

  -- F3 reject UX (structured category alongside free-text dismissedReason)
  ADD COLUMN "dismissedCategory"    TEXT;

-- ============================================================================
-- 3. OrganizationSettings — F3 consent + token budget.
-- ============================================================================
-- docBodyToLLM is a NEW outbound data class consent (full doc body to Claude).
-- Default OFF — orgs must explicitly opt in. Distinct from noLLMMode which
-- governs metadata-only LLM calls. Re-using noLLMMode would silently widen
-- consent. See memory/project_impact_feature_system_design.md §2.
ALTER TABLE "organization_settings"
  ADD COLUMN "docBodyToLLM"              BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "drafterTokenBudgetPerHour" INTEGER NOT NULL DEFAULT 10000;
