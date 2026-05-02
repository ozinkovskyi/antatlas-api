/*
  Warnings:

  - You are about to drop the column `relatedCommits` on the `freshness_scores` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "freshness_scores" DROP COLUMN "relatedCommits";
