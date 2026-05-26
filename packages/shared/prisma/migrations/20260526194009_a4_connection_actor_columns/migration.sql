-- AlterTable
ALTER TABLE "confluence_connections" ADD COLUMN     "connectedByClerkUserId" TEXT,
ADD COLUMN     "lastTokenRefreshAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "github_connections" ADD COLUMN     "connectedByClerkUserId" TEXT,
ADD COLUMN     "lastTokenRefreshAt" TIMESTAMP(3);

