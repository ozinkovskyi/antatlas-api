-- AlterTable
ALTER TABLE "doc_sources" ADD COLUMN     "allowMacroStrip" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "doc_update_proposals" ADD COLUMN     "draftStrippedMacros" BOOLEAN NOT NULL DEFAULT false;
