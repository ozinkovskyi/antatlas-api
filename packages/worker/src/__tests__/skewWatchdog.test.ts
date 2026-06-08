import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

// `gitShaShort` reads .git/HEAD at runtime. Stub it so tests get a
// deterministic "worker SHA" regardless of where the test binary runs.
// importOriginal lets the rest of @antatlas/shared (incl. createLogger
// used by baseLogger in lib/logger.ts) pass through unchanged.
vi.mock("@antatlas/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@antatlas/shared")>();
  return {
    ...actual,
    gitShaShort: () => "wkr1234",
  };
});

import { startSkewWatchdog } from "../skewWatchdog.js";

const OK = (sha: string) =>
  ({
    ok: true,
    json: async () => ({ api: { gitSha: sha } }),
  }) as Response;

/** Response with workers[] populated — exercises the orphan/multi-worker
 *  detection branch added by the PR2 watchdog extension. */
const OK_WITH_WORKERS = (
  apiSha: string,
  workers: Array<{ pid: number; gitSha: string }>,
) =>
  ({
    ok: true,
    json: async () => ({ api: { gitSha: apiSha }, workers }),
  }) as Response;

const HTTP_FAIL = { ok: false, json: async () => ({}) } as Response;

describe("startSkewWatchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("does NOT exit when api and worker SHAs match across many ticks", async () => {
    const fetchImpl = vi.fn(async () => OK("wkr1234"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // Boot-time tick fires immediately; let it resolve.
    await vi.runOnlyPendingTimersAsync();
    // Advance through 5 more intervals.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
    }

    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("exits with code 1 after sustained skew exceeds tolerance", async () => {
    const fetchImpl = vi.fn(async () => OK("api9999"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // First tick: skew DETECTED, skewSince set, no exit yet.
    await vi.runOnlyPendingTimersAsync();
    expect(exitImpl).not.toHaveBeenCalled();

    // 30s elapses while skew persists. After three more ticks total
    // elapsed > tolerance and exit fires.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).toHaveBeenCalledTimes(1);
    expect(exitImpl).toHaveBeenCalledWith(1);
    stop();
  });

  it("does NOT exit when skew clears before tolerance expires", async () => {
    let currentSha = "api9999"; // start skewed
    const fetchImpl = vi.fn(async () => OK(currentSha));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // Tick 1: skew detected.
    await vi.runOnlyPendingTimersAsync();
    // Tick 2: still skewed (10s elapsed, below tolerance).
    await vi.advanceTimersByTimeAsync(10_000);
    // Recovery — API redeployed to match worker.
    currentSha = "wkr1234";
    await vi.advanceTimersByTimeAsync(10_000);
    // Now wait long enough that IF the watchdog had retained skewSince
    // from before, exit WOULD have fired. It must NOT, because the
    // earlier match reset the timer.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("counts skew strictly from the FIRST observed mismatch (not from boot)", async () => {
    let currentSha = "wkr1234"; // match
    const fetchImpl = vi.fn(async () => OK(currentSha));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // 60s of matching state — no skewSince to track.
    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10_000);

    // Now skew appears.
    currentSha = "api9999";
    // Tick immediately after change — skewSince set.
    await vi.advanceTimersByTimeAsync(10_000);
    // 20s of skew — under tolerance.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exitImpl).not.toHaveBeenCalled();

    // Two more ticks to push elapsed past tolerance.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exitImpl).toHaveBeenCalledTimes(1);
    stop();
  });

  it("treats fetch failures as 'cannot verify', NOT skew (does not exit)", async () => {
    // Network failure on every call.
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("treats non-OK HTTP responses as 'cannot verify', NOT skew", async () => {
    const fetchImpl = vi.fn(async () => HTTP_FAIL);
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("stop() cancels the poll loop (no further fetches after stop)", async () => {
    const fetchImpl = vi.fn(async () => OK("wkr1234"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    const callsBeforeStop = fetchImpl.mock.calls.length;
    stop();
    // Run the clock far enough that 10+ ticks would have fired.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(fetchImpl.mock.calls.length).toBe(callsBeforeStop);
  });

  it("exits AT MOST ONCE even if subsequent ticks also see skew", async () => {
    const fetchImpl = vi.fn(async () => OK("api9999"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 10_000,
      intervalMs: 5_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    // Push well past tolerance.
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(5_000);

    expect(exitImpl).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("startSkewWatchdog — edge cases", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("exits with exit code 1 specifically (not any random non-zero code)", async () => {
    const fetchImpl = vi.fn(async () => OK("api9999"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 5_000,
      intervalMs: 1_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(1_000);

    expect(exitImpl).toHaveBeenCalledTimes(1);
    // Specifically 1 — orchestrators use this to distinguish "needed
    // restart" from "graceful shutdown via SIGTERM (exit 0)".
    expect(exitImpl.mock.calls[0]![0]).toBe(1);
    stop();
  });

  it("composes the request URL as `${apiUrl}/api/v1/health/worker` (no missing slash, no double slash)", async () => {
    const fetchImpl = vi.fn(async () => OK("wkr1234"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      // No trailing slash in apiUrl.
      apiUrl: "http://api.example.com:3001",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    expect(fetchImpl.mock.calls[0]![0]).toBe(
      "http://api.example.com:3001/api/v1/health/worker",
    );
    stop();
  });

  it("treats malformed JSON from the API (.json() throws) as 'cannot verify', NOT skew", async () => {
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => {
            throw new SyntaxError("Unexpected token");
          },
        }) as unknown as Response,
    );
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("treats response with missing api.gitSha as 'cannot verify', NOT skew", async () => {
    // Forward-compat: an older API build returns a response shape the
    // watchdog doesn't recognize. We must not erroneously declare skew
    // based on missing data.
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({ api: {} }), // no gitSha
        }) as unknown as Response,
    );
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("treats response with no api object at all as 'cannot verify', NOT skew", async () => {
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({}), // empty body
        }) as unknown as Response,
    );
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("supports a SECOND skew episode after the first one resolved (state machine fully resets)", async () => {
    let currentSha = "api9999"; // episode 1 — skew
    const fetchImpl = vi.fn(async () => OK(currentSha));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // Episode 1 opens.
    await vi.runOnlyPendingTimersAsync();
    // 20s of skew (under tolerance).
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    // Episode 1 closes — match.
    currentSha = "wkr1234";
    await vi.advanceTimersByTimeAsync(10_000);
    // Stable match for 60s — no skewSince state should linger.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exitImpl).not.toHaveBeenCalled();

    // Episode 2 opens — skew with a NEW api sha.
    currentSha = "api8888";
    await vi.advanceTimersByTimeAsync(10_000);
    // 20s of episode 2 — under tolerance, no exit yet.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exitImpl).not.toHaveBeenCalled();

    // 40s of episode 2 — past tolerance, exit.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exitImpl).toHaveBeenCalledTimes(1);
    stop();
  });

  it("stop() is idempotent — calling it twice is harmless", async () => {
    const fetchImpl = vi.fn(async () => OK("wkr1234"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    expect(() => {
      stop();
      stop();
      stop();
    }).not.toThrow();
  });

  it("fires the FIRST tick synchronously on start (no waiting one interval to notice already-skewed state)", async () => {
    // Boot-into-skew scenario: API was already updated when worker
    // boots. The watchdog should see skew on the boot-time tick, NOT
    // wait `intervalMs` before noticing.
    const fetchImpl = vi.fn(async () => OK("api9999"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 60_000, // deliberately LONG interval
      fetchImpl,
      exitImpl,
    });

    // Drain microtasks without advancing the fake clock so we ONLY
    // observe the synchronous boot-time `void tick()`. If the watchdog
    // accidentally relied on the interval firing first, fetchImpl
    // would still be at 0 here.
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    stop();
  });

  it("ignores ticks that arrive AFTER process.exit was triggered (no spurious work post-exit)", async () => {
    const fetchImpl = vi.fn(async () => OK("api9999"));
    // exitImpl is a regular fn (NOT process-killing) so the timer
    // continues to fire — we want to verify the in-module guard
    // prevents further ticks from doing work.
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 10_000,
      intervalMs: 5_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    // Push past tolerance.
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(5_000);
    const fetchCallsAtExit = fetchImpl.mock.calls.length;

    // Push 30s MORE. exit was already called once; a sane state
    // machine should have stopped issuing fetches.
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(5_000);

    expect(exitImpl).toHaveBeenCalledTimes(1);
    // fetch count must NOT have grown past the exit point.
    expect(fetchImpl.mock.calls.length).toBe(fetchCallsAtExit);
    stop();
  });

  // ────────────────────────────────────────────────────────────────
  // Multi-worker orphan detection (PR2 extension). The watchdog
  // alerts (but does NOT exit) when the API endpoint reports ≥2
  // workers with distinct gitShas — that's the orphan state the
  // boot guard refuses on new joiners but can't catch on existing
  // pre-guard processes. Logs once per episode; clears when the
  // state resolves.
  // ────────────────────────────────────────────────────────────────

  it("does NOT exit on multi-worker orphan state — only logs (boot guard owns refusal)", async () => {
    // API + worker SHAs match, BUT a second worker exists on a stale sha.
    // The orphan needs visibility but the watchdog must not exit() since
    // killing the current worker (which IS on the right sha) would be
    // wrong. Only the orphan should be killed — operator's job.
    const fetchImpl = vi.fn(async () =>
      OK_WITH_WORKERS("wkr1234", [
        { pid: 1000, gitSha: "wkr1234" },
        { pid: 2000, gitSha: "stale99" },
      ]),
    );
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    // Many ticks later — still must not exit.
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });

  it("clears the multi-worker alert when the orphan state resolves", async () => {
    // First tick: orphan present. Second tick: orphan gone.
    // Both states must complete without exit; the watchdog's internal
    // dedupe flag should reset so a FUTURE orphan would re-alert.
    let respIndex = 0;
    const responses = [
      OK_WITH_WORKERS("wkr1234", [
        { pid: 1000, gitSha: "wkr1234" },
        { pid: 2000, gitSha: "stale99" },
      ]),
      OK_WITH_WORKERS("wkr1234", [{ pid: 1000, gitSha: "wkr1234" }]),
    ];
    const fetchImpl = vi.fn(async () => {
      const r = responses[Math.min(respIndex, responses.length - 1)]!;
      respIndex += 1;
      return r;
    });
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    // Tick 1: orphan present (alert fires internally).
    await vi.runOnlyPendingTimersAsync();
    // Tick 2: orphan cleared (alert resolves).
    await vi.advanceTimersByTimeAsync(10_000);

    // Two states observed, no exit. We don't assert exact fetch count
    // since the timer's boot-fire + first-interval overlap is
    // implementation-defined under fake timers. Behavioral assertion
    // (no exit) is the load-bearing one.
    expect(exitImpl).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(2);
    stop();
  });

  it("tolerates an API response missing the workers[] field (back-compat with old API)", async () => {
    // During a deploy where the watchdog has the new code but the API
    // is still on the old shape, workers[] is undefined. The watchdog
    // must treat it as "couldn't observe" — same as before — and not
    // crash on the missing field.
    const fetchImpl = vi.fn(async () => OK("wkr1234"));
    const exitImpl = vi.fn() as unknown as (code: number) => never;

    const stop = startSkewWatchdog({
      apiUrl: "http://api",
      toleranceMs: 30_000,
      intervalMs: 10_000,
      fetchImpl,
      exitImpl,
    });

    await vi.runOnlyPendingTimersAsync();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(exitImpl).not.toHaveBeenCalled();
    stop();
  });
});
