-- Collapse any pre-existing duplicate (orgId, docSourceId) rows in doc_code_matches
-- before adding the unique constraint. The keeper is the most recently decided row;
-- duplicates would only exist due to the race that this migration is closing.
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY "orgId", "docSourceId"
      ORDER BY "decidedAt" DESC, "createdAt" DESC, id DESC
    ) AS rn
  FROM "doc_code_matches"
)
DELETE FROM "doc_code_matches"
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

-- CreateIndex
CREATE UNIQUE INDEX "doc_code_matches_orgId_docSourceId_key" ON "doc_code_matches"("orgId", "docSourceId");
