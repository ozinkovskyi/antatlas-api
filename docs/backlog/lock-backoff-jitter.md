# `runWithOrgLock` — exponential backoff + jitter

**Status:** Backlog — P2 defensive.
**Effort estimate:** 4 hours.
**Depends on:** nothing.

---

## The finding

`runWithOrgLock.ts:13-14`:
```ts
export const LOCK_BUSY_DELAY_MS = 5_000;
export const MAX_LOCK_BUSY_RETRIES = 12; // ~60s total backoff before giving up
```

Fixed 5s delay, no jitter. Two failure modes this enables:

1. **Synchronized retry storm.** A webhook batch arrives (e.g. 10 PR-merge events) and all enqueue refresh-chain jobs at almost the same instant. They all retry at +5s, +10s, +15s… in lockstep — at every tick they all hit Redis simultaneously, all see lock busy, all re-enqueue. Effectively a self-DoS on Redis with `12 × N retries × ZADD` writes.

2. **Worst-case wait is too short.** 12 × 5s = 60s. For a drafter holding the proposal scope (still 3-8 min after the scope split — they share scope across drafters), 60s exhausts way before the drafter finishes. We end up in the silent-drop path even though waiting another 2 min would have succeeded.

## Proposed fix

```ts
function nextDelayMs(retries: number): number {
  // exponential up to a cap, with full jitter
  const base = Math.min(60_000, 5_000 * Math.pow(2, retries - 1)); // 5,10,20,40,60,60,…
  return Math.floor(Math.random() * base); // full jitter (Marc Brooker's recommendation)
}

export const MAX_LOCK_BUSY_RETRIES = 8; // ~5min total worst-case with the cap
```

Total worst-case backoff with cap at 60s and 8 retries:
- 5 + 10 + 20 + 40 + 60 + 60 + 60 + 60 ≈ **5 minutes 15 seconds**

Better than today (silent-drop at 60s) and better at the tail (jitter prevents synchronization).

## Risk

- Retries take longer to give up — a TRULY stuck lock will hold the job in BullMQ for 5+ min before drop. With `refresh-silent-drop-visibility.md` shipped, the user sees this gracefully. Without it, this could feel worse than the current state.

So: **ship `refresh-silent-drop-visibility.md` first**, then this.

## Verification

- Unit test: `nextDelayMs(1)` < 5000, `nextDelayMs(5)` < 60000, `nextDelayMs(10)` < 60000.
- Unit test: jitter — across 100 calls of `nextDelayMs(3)`, the spread covers >50% of the [0, 20000) range.
- Existing `runWithOrgLock.test.ts` lock-busy retry tests stay green — they assert behavior, not specific delay values (verify and adjust if needed).

## Out of scope

- Adaptive backoff based on observed lock-hold-time history (would need telemetry).
- Per-scope tuning (drafter holds longer than ingest; could differentiate caps). Solid P3 once we have hold-time metrics.
