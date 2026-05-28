-- v2.1 — reset existing OrganizationSettings rows to NULL so they
-- pick up the new env-configurable default (5_000_000) instead of the
-- old hard-coded 10_000_000 they were seeded with by the previous
-- migration. Any row whose value is NOT the legacy default is treated
-- as an intentional per-org override and left untouched.
--
-- Hand-written companion to 20260528093817_nullable_monthly_token_quota
-- (which only altered the column shape). Splitting into two keeps
-- the Prisma-generated schema migration unedited.

UPDATE organization_settings
   SET "monthlyTokenQuota" = NULL
 WHERE "monthlyTokenQuota" = 10000000;
