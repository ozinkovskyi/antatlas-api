-- CreateTable
CREATE TABLE "organization_settings" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "categoryWeights" JSONB,
    "relevanceThreshold" DOUBLE PRECISION,
    "driftingMaxDays" INTEGER,
    "noLLMMode" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_settings_orgId_key" ON "organization_settings"("orgId");

-- AddForeignKey
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
