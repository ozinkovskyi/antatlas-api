-- Create the Spec table.
CREATE TABLE "specs" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "title" TEXT,
    "contentHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "specs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "specs_orgId_source_externalId_key" ON "specs"("orgId", "source", "externalId");
CREATE INDEX "specs_orgId_idx" ON "specs"("orgId");

ALTER TABLE "specs" ADD CONSTRAINT "specs_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Pre-existing specId values are free-form strings without a corresponding row in `specs`.
-- Null them out before adding the FK so the constraint can be enforced.
UPDATE "doc_code_matches" SET "specId" = NULL WHERE "specId" IS NOT NULL;
UPDATE "match_decision_logs" SET "specId" = NULL WHERE "specId" IS NOT NULL;

-- Add FK constraints (SET NULL on delete to keep historical match rows after spec removal).
ALTER TABLE "doc_code_matches" ADD CONSTRAINT "doc_code_matches_specId_fkey"
    FOREIGN KEY ("specId") REFERENCES "specs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "match_decision_logs" ADD CONSTRAINT "match_decision_logs_specId_fkey"
    FOREIGN KEY ("specId") REFERENCES "specs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
