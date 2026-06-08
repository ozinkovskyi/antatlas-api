// Worker-side RefreshLifecycle singleton (ATL-057). Mirrors the API
// pattern in packages/api/src/lib/refreshLifecycle.ts. Each handler
// imports this instance and calls .advance() / .finish() at stage
// transitions; wrapWithLifecycle.ts uses it to guarantee terminal
// closure even on unhandled exceptions.

import { PrismaClient } from "@prisma/client";
import { RefreshLifecycle } from "@antatlas/shared";
import { baseLogger } from "./logger.js";

const prisma = new PrismaClient();

// onTerminalRace wired to a dedicated logger so the parallel-chain race
// is observable. Pre-hardening this race silently killed the
// linkDocsToCode → computeFreshness hop on the 2026-06-08 cc_app
// incident — IllegalTransitionError → wrapWithLifecycle caught →
// BullMQ marked failed → no UI signal. Now it's a structured warning.
const lifecycleLogger = baseLogger("refreshLifecycle");

export const refreshLifecycle = new RefreshLifecycle({
  prisma,
  onTerminalRace: (event) => {
    lifecycleLogger.warn(event, "refresh.terminal_race — late hop tried to advance a finished row");
  },
});
