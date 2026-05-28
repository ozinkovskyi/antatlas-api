-- AlterTable
ALTER TABLE "organization_settings" ALTER COLUMN "monthlyTokenQuota" DROP NOT NULL,
ALTER COLUMN "monthlyTokenQuota" DROP DEFAULT;
