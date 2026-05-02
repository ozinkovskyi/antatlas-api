/*
  Warnings:

  - A unique constraint covering the columns `[eventId,filePath]` on the table `changed_file_signals` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "changed_file_signals_eventId_filePath_key" ON "changed_file_signals"("eventId", "filePath");
