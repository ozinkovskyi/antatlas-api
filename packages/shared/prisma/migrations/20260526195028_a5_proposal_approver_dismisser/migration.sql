-- AlterTable
ALTER TABLE "doc_update_proposals" ADD COLUMN     "appliedByClerkUserId" TEXT,
ADD COLUMN     "dismissedAt" TIMESTAMP(3),
ADD COLUMN     "dismissedByClerkUserId" TEXT;

