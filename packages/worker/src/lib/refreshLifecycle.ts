// Worker-side RefreshLifecycle singleton (ATL-057). Mirrors the API
// pattern in packages/api/src/lib/refreshLifecycle.ts. Each handler
// imports this instance and calls .advance() / .finish() at stage
// transitions; wrapWithLifecycle.ts uses it to guarantee terminal
// closure even on unhandled exceptions.

import { PrismaClient } from "@prisma/client";
import { RefreshLifecycle } from "@antatlas/shared";

const prisma = new PrismaClient();

export const refreshLifecycle = new RefreshLifecycle({ prisma });
