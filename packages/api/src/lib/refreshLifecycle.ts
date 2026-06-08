// Process-wide RefreshLifecycle singleton (ATL-056). Routes import this
// instance instead of instantiating their own — same pattern as the
// `prisma` singleton in `./prisma.ts`. Tests can mock by vi-mocking
// the module: `vi.mock("../lib/refreshLifecycle.js")`.

import { RefreshLifecycle } from "@antatlas/shared";
import { prisma } from "./prisma.js";

export const refreshLifecycle = new RefreshLifecycle({ prisma });
