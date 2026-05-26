import { PrismaClient } from "@prisma/client";

// B5 — process-wide PrismaClient singleton. Every route + middleware
// imports THIS instance instead of constructing its own; that's what
// keeps the Postgres connection pool count at 1 instead of N (one per
// route file). The `vi.mock("@prisma/client")` pattern still intercepts
// the constructor call below, so test mocks continue to work.
export const prisma = new PrismaClient();
