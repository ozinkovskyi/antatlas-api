-- CreateTable
CREATE TABLE "processed_webhook_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "svixId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "processed_webhook_events_receivedAt_idx" ON "processed_webhook_events"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "processed_webhook_events_provider_svixId_key" ON "processed_webhook_events"("provider", "svixId");

