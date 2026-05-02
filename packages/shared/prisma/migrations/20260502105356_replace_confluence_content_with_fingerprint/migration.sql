/*
  Warnings:

  - You are about to drop the column `content` on the `confluence_pages` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "confluence_pages" DROP COLUMN "content",
ADD COLUMN     "structuralFingerprint" JSONB;
