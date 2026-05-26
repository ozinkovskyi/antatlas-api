-- AlterTable
ALTER TABLE "confluence_connections" DROP COLUMN "connectedByClerkUserId",
ADD COLUMN     "lastRefreshedByClerkUserId" TEXT,
ADD COLUMN     "originallyConnectedByClerkUserId" TEXT;

-- AlterTable
ALTER TABLE "github_connections" DROP COLUMN "connectedByClerkUserId",
ADD COLUMN     "lastRefreshedByClerkUserId" TEXT,
ADD COLUMN     "originallyConnectedByClerkUserId" TEXT;

