-- AlterTable
ALTER TABLE "doc_freshness_states" ADD COLUMN     "evidenceEventIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "evidenceSignalIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
