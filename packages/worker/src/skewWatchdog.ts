// Deploy-skew watchdog: when the worker's gitSha disagrees with the API's
// for longer than `toleranceMs`, the worker process.exit(1)'s so its
// orchestrator (k8s pod, fly machine, systemd unit) brings it back up at
// the current image — restoring api ↔ worker sha parity automatically.
//
// Design notes:
//   • Skew is detected positively (api.gitSha returned AND ≠ workerSha).
//     A network failure on the poll is NOT skew — we'd otherwise dead-loop
//     restart whenever the API is briefly unreachable.
//   • Tolerance defaults to 5 minutes. A typical rolling deploy completes
//     in 1-2 minutes; 5 min gives safety headroom without leaving a
//     genuinely-stuck worker live for too long.
//   • Process exit is deliberate — not SIGTERM. The shutdown handler in
//     index.ts already covers the SIGTERM-driven cleanup path; for skew
//     we want the noisier exit code 1 so the log line is unambiguous.

import { gitShaShort } from "@antatlas/shared";
import { baseLogger } from "./lib/logger.js";

const logger = baseLogger("skewWatchdog");

export interface SkewWatchdogOptions {
  apiUrl: string;
  toleranceMs: number;
  intervalMs: number;
  // Injection seams so tests can replace fetch + exit + timers without
  // monkey-patching globals.
  fetchImpl?: typeof fetch;
  exitImpl?: (code: number) => never;
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
}

interface ApiHealthResponseShape {
  api: { gitSha: string };
  /** Per-pid worker records — added in the orphan-guard work. Optional
   *  here for back-compat with an older API that doesn't ship the field
   *  yet (treated as "couldn't observe" → no alert). */
  workers?: Array<{ pid: number; gitSha: string }>;
  multiWorker?: boolean;
  workerShaSkew?: boolean;
}

/**
 * Start the watchdog. Returns a `stop()` function that cancels the poll
 * loop — used by the shutdown handler in index.ts and by tests.
 */
export function startSkewWatchdog(opts: SkewWatchdogOptions): () => void {
  const fetchFn = opts.fetchImpl ?? fetch;
  const exitFn = opts.exitImpl ?? ((code: number) => process.exit(code));
  const setIntervalFn = opts.setIntervalImpl ?? setInterval;
  const clearIntervalFn = opts.clearIntervalImpl ?? clearInterval;

  const workerSha = gitShaShort();
  let skewSince: number | null = null;
  let exited = false;
  // Orphan-multi-worker alert dedupe — only log once per episode.
  // Reset when workers.length drops back to 1 OR all match.
  let multiWorkerAlertActive = false;

  async function tick(): Promise<void> {
    if (exited) return;
    let apiSha: string | null = null;
    let workers: Array<{ pid: number; gitSha: string }> = [];
    try {
      const resp = await fetchFn(`${opts.apiUrl}/api/v1/health/worker`);
      if (!resp.ok) return;
      const body = (await resp.json()) as ApiHealthResponseShape;
      apiSha = body?.api?.gitSha ?? null;
      workers = body?.workers ?? [];
    } catch {
      // Network failure → treat as "could not verify", NOT as skew.
      return;
    }
    if (!apiSha) return;

    // Orphan / multi-worker detection — distinct from api↔worker skew.
    // Boot guard refuses NEW workers from joining a mismatched cluster,
    // but pre-existing orphans from before the guard was deployed (or
    // started in a window where guard hadn't yet written its key) still
    // need to be surfaced. We log when ≥2 workers AND ≥2 distinct shas
    // are observed; the boot guard already exits(2) the JOINING side
    // when it sees this state, so this signal is mostly for legacy
    // cleanup observability.
    const uniqueWorkerShas = new Set(workers.map((w) => w.gitSha));
    const hasMultiWorker = workers.length > 1;
    const hasShaSkew = uniqueWorkerShas.size > 1;
    if (hasMultiWorker && hasShaSkew) {
      if (!multiWorkerAlertActive) {
        multiWorkerAlertActive = true;
        logger.warn(
          { workers, uniqueShas: Array.from(uniqueWorkerShas) },
          "Multi-worker orphan state detected — boot guard will refuse new joiners; existing orphans need manual cleanup (pnpm dev:restart)",
        );
      }
    } else if (multiWorkerAlertActive) {
      multiWorkerAlertActive = false;
      logger.info(
        { workers },
        "Multi-worker orphan state cleared",
      );
    }

    if (apiSha === workerSha) {
      if (skewSince !== null) {
        logger.warn(
          { apiSha, workerSha },
          "Deploy skew cleared — api and worker on same gitSha again",
        );
        skewSince = null;
      }
      return;
    }

    // Mismatch.
    if (skewSince === null) {
      skewSince = Date.now();
      logger.warn(
        { apiSha, workerSha, toleranceMs: opts.toleranceMs },
        "Deploy skew detected — watching for tolerance window",
      );
      return;
    }
    const elapsed = Date.now() - skewSince;
    if (elapsed > opts.toleranceMs) {
      exited = true;
      clearIntervalFn(timer);
      logger.error(
        { apiSha, workerSha, elapsedMs: elapsed },
        "Persistent deploy skew — exiting for orchestrator restart",
      );
      exitFn(1);
    }
  }

  // Fire once immediately so a worker booting into an already-skewed
  // state doesn't have to wait one interval before noticing.
  void tick();
  const timer = setIntervalFn(() => {
    void tick();
  }, opts.intervalMs);

  return function stop(): void {
    clearIntervalFn(timer);
  };
}
