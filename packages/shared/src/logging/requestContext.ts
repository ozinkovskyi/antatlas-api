// ATL-014 — Per-request observability context.
//
// `requestId` is the unique handle for an HTTP request as it traverses
// the stack: API route → enqueued job → worker chain. The string
// follows the pino convention `${prefix}_${randomChars}` so it is
// recognisable in logs without parsing.
//
// `parentRequestId` lives on enqueued job payloads so a worker run can
// be joined back to the API request that triggered it. The chain
// hand-off (worker enqueues a downstream job) re-uses the SAME
// `parentRequestId` — one user click can fan out to many jobs and the
// audit story stays singular.

const REQ_ID_PREFIX = "req";
const REQ_ID_RANDOM_LEN = 16;
// RFC 4648 base64url alphabet. Crypto-random for unpredictability —
// inbound `X-Request-Id` headers should NOT be trusted by default
// (see acceptInboundRequestId) so this is the canonical generator.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface RequestContext {
  requestId: string;
  orgId?: string | null;
  userId?: string | null;
}

export function generateRequestId(): string {
  // Use Web Crypto when available (Node 19+), fall back to a non-crypto
  // RNG for synthetic environments where crypto is shimmed out (tests
  // sometimes inject `Math.random` for determinism). Real prod paths
  // always hit the crypto path.
  const cryptoLike =
    typeof globalThis !== "undefined" &&
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
      ? globalThis.crypto
      : null;
  let chars = "";
  if (cryptoLike) {
    const bytes = new Uint8Array(REQ_ID_RANDOM_LEN);
    cryptoLike.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      chars += ALPHABET[bytes[i]! % ALPHABET.length];
    }
  } else {
    for (let i = 0; i < REQ_ID_RANDOM_LEN; i++) {
      chars += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
  }
  return `${REQ_ID_PREFIX}_${chars}`;
}

// Accept an inbound `X-Request-Id` only when it matches the strict
// shape we issue ourselves. Rejecting malformed/hostile values prevents
// log injection (CR/LF, ANSI escapes, oversized strings) and keeps the
// downstream trace alphabet stable. Returning `null` means "ignore the
// header — generate fresh."
const VALID_REQ_ID = /^req_[A-Za-z0-9_-]{1,32}$/;

export function acceptInboundRequestId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > 36) return null;
  if (!VALID_REQ_ID.test(raw)) return null;
  return raw;
}
