// Process-wide RefreshLifecycle singleton (ATL-056). Routes import this
// instance instead of instantiating their own — same pattern as the
// `prisma` singleton in `./prisma.ts`. Tests can mock by vi-mocking
// the module: `vi.mock("../lib/refreshLifecycle.js")`.

import { RefreshLifecycle, createLogger } from "@antatlas/shared";
import { prisma } from "./prisma.js";

// onTerminalRace wired to a dedicated logger so the parallel-chain race
// (advance() called on a row another hop already finished) is observable
// in prod. Pre-hardening this surface was a silent BullMQ failure —
// the 2026-06-08 cc_app incident.
const lifecycleLogger = createLogger("refreshLifecycle");

export const refreshLifecycle = new RefreshLifecycle({
  prisma,
  onTerminalRace: (event) => {
    lifecycleLogger.warn(event, "refresh.terminal_race — late hop tried to advance a finished row");
  },
});
