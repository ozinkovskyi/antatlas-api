import { clerkClient } from "@clerk/fastify";

// B1 — display-name resolver. Bulk-fetches Clerk user records and caches
// the {displayName, email} projection for 5 minutes so per-list-call
// fan-out doesn't hammer the Clerk API. The cache lives in process memory
// — single-instance API is the deployment model today; if we scale out
// to multiple API pods later, swap the Map for Redis without changing
// the call sites.

export interface ClerkUserSummary {
  clerkUserId: string;
  displayName: string;
  email: string | null;
}

interface CacheEntry {
  summary: ClerkUserSummary;
  fetchedAt: number;
}

const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, CacheEntry>();

function pickDisplayName(user: {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  emailAddresses?: Array<{ emailAddress: string }>;
  id: string;
}): string {
  // Prefer full name, then username, then primary email, then the raw
  // clerkUserId as a last resort. This mirrors how Clerk's own dashboard
  // renders users — reviewers should see what they'd see in Clerk.
  const full = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  if (full) return full;
  if (user.username) return user.username;
  if (user.emailAddresses && user.emailAddresses[0]) {
    return user.emailAddresses[0].emailAddress;
  }
  return user.id;
}

function fallback(clerkUserId: string): ClerkUserSummary {
  return { clerkUserId, displayName: clerkUserId, email: null };
}

/**
 * Resolve a batch of Clerk user ids to {displayName, email}. Returns one
 * entry per input id; entries that can't be resolved (Clerk error, user
 * deleted, id malformed) get a fallback whose displayName is the raw id
 * — the UI can render the fallback verbatim and the reviewer still has
 * the Clerk id to cross-reference.
 *
 * Deduplicates the input internally so callers can pass list-derived
 * arrays without thinking about it.
 */
export async function resolveClerkUsers(
  clerkUserIds: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, ClerkUserSummary>> {
  const out = new Map<string, ClerkUserSummary>();
  const now = Date.now();
  const uniqueIds = new Set<string>();
  for (const id of clerkUserIds) {
    if (typeof id === "string" && id.length > 0) uniqueIds.add(id);
  }
  if (uniqueIds.size === 0) return out;

  const toFetch: string[] = [];
  for (const id of uniqueIds) {
    const hit = cache.get(id);
    if (hit && now - hit.fetchedAt < CACHE_TTL_MS) {
      out.set(id, hit.summary);
    } else {
      toFetch.push(id);
    }
  }
  if (toFetch.length === 0) return out;

  try {
    // Clerk paginates at 500 user ids per request; we don't expect to
    // exceed that in a single AntAtlas org for the foreseeable future
    // (a 500-engineer org sending one list response is the edge), so a
    // single call covers it. Chunk if we ever do hit the limit.
    const { data } = await clerkClient.users.getUserList({
      userId: toFetch,
      limit: Math.min(toFetch.length, 500),
    });
    const fetchedIds = new Set<string>();
    for (const user of data) {
      const summary: ClerkUserSummary = {
        clerkUserId: user.id,
        displayName: pickDisplayName(user),
        email: user.emailAddresses?.[0]?.emailAddress ?? null,
      };
      out.set(user.id, summary);
      cache.set(user.id, { summary, fetchedAt: now });
      fetchedIds.add(user.id);
    }
    // Any id we asked for but didn't get back → cache the fallback so
    // we don't re-query for a deleted user on every list refresh.
    for (const id of toFetch) {
      if (!fetchedIds.has(id)) {
        const fb = fallback(id);
        out.set(id, fb);
        cache.set(id, { summary: fb, fetchedAt: now });
      }
    }
  } catch {
    // Clerk failure: every id in `toFetch` falls back to its raw form.
    // Do NOT cache the fallback — we want to retry next call.
    for (const id of toFetch) {
      out.set(id, fallback(id));
    }
  }
  return out;
}

/**
 * Test-only helper to clear the in-process cache between vitest cases.
 * Not exported from the module index; callers reach into the service.
 */
export function _clearClerkUserCacheForTests(): void {
  cache.clear();
}
