import type { FastifyInstance } from "fastify";
import { type MatchStatus } from "@prisma/client";
import { z } from "zod";
import {
  NotFoundError,
  JOBS,
  isDisplayTrusted,
  DISPLAY_TRUSTED_STATUSES,
  STUCK_SYNC_AFTER_MS,
  resolveOwners,
  enqueue,
  deriveJobId,
  type CodeownersRule,
} from "@antatlas/shared";
import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { confluenceQueue, githubQueue, freshnessQueue, validateIngestReposPayload } from "../services/queue.service.js";
import { recordAuditEvent } from "../lib/audit.js";

import { prisma } from "../lib/prisma.js";

// S4.1 — server-built one-liner the dashboard row renders verbatim. Keep the
// wording centralised here so the frontend doesn't have to re-derive it (and
// so we can adjust phrasing later without a frontend release). Returns null
// when there's nothing meaningful to surface.
function buildTriggerSummary(
  events: Array<{ commitHeadline: string | null; repo: { name: string }; authoredAt: Date }>,
  signals: Array<{ changeType: string; pointer: string }>,
): string | null {
  if (signals.length === 0 && events.length === 0) return null;
  const ago = (when: Date): string => {
    const ms = Date.now() - when.getTime();
    const days = Math.floor(ms / (24 * 60 * 60 * 1000));
    if (days <= 0) return "today";
    if (days === 1) return "1d ago";
    return `${days}d ago`;
  };

  // Spec signals are the more specific surface — prefer them when present.
  if (signals.length > 0) {
    const top = signals[0]!;
    if (signals.length === 1) {
      return `${top.changeType} at ${top.pointer}`;
    }
    return `${top.changeType} at ${top.pointer} (+${signals.length - 1} more)`;
  }

  // Otherwise fall back to commit headlines.
  const top = events[0]!;
  const headline = top.commitHeadline ?? "code change";
  const where = top.repo.name;
  const when = ago(top.authoredAt);
  if (events.length === 1) {
    return `${headline} in ${where} (${when})`;
  }
  return `${events.length} commits in ${where} (latest: ${when})`;
}

const pagesQuerySchema = z.object({
  score: z.enum(["fresh", "drifting", "stale", "dead"]).optional(),
  spaceKey: z.string().optional(),
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(20),
  sortBy: z.enum(["staleDays", "computedAt"]).default("staleDays"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export async function freshnessRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET /api/v1/freshness/summary
    app.get("/api/v1/freshness/summary", async (request, reply) => {
      const [grouped, unknownCount] = await Promise.all([
        prisma.freshnessScore.groupBy({
          by: ["score"],
          // Trust gate at read time: only count rows whose underlying DocCodeMatch
          // is trusted (auto_linked or confirmed). Stale FreshnessScore rows from
          // before a status change can otherwise persist (computeFreshness only
          // re-runs on sync, not on match-status edits) and inflate the summary.
          where: {
            orgId: request.org.id,
            page: {
              docSource: {
                matches: {
                  some: {
                    orgId: request.org.id,
                    status: { in: [...DISPLAY_TRUSTED_STATUSES] },
                  },
                },
              },
            },
          },
          _count: { id: true },
        }),
        prisma.docFreshnessState.count({
          where: { orgId: request.org.id, state: "unknown" },
        }),
      ]);

      const summary = { fresh: 0, drifting: 0, stale: 0, dead: 0, unknown: unknownCount };
      for (const row of grouped) {
        const key = row.score as keyof typeof summary;
        if (key in summary) {
          summary[key] = row._count.id;
        }
      }

      return reply.send(summary);
    });

    // GET /api/v1/freshness/pages
    app.get<{ Querystring: z.infer<typeof pagesQuerySchema> }>(
      "/api/v1/freshness/pages",
      async (request, reply) => {
        const query = pagesQuerySchema.parse(request.query);
        const skip = (query.page - 1) * query.pageSize;

        // Trust gate at read time: only return FreshnessScore rows whose
        // underlying DocCodeMatch is trusted (auto_linked/confirmed).
        // computeFreshness deletes untrusted rows on its own pass but does not
        // re-run when a reviewer changes match status, so legacy rows can leak.
        // Filtering here is the canonical guard — see auditFreshnessVsQueue.ts.
        //
        // Draft exception: AI-generated drafts (ConfluencePage.status === "draft")
        // bypass the trust gate. They were just produced for the user; hiding them
        // until a Confirm happens would make the generation flow appear silently
        // broken ("I generated a doc, where did it go?"). The frontend tags them
        // with `isDraft: true` (line ~192) so the table renders a Draft pill,
        // and they're excluded from the summary buckets below — they're shown
        // but not counted as fresh/drifting/stale.
        const where = {
          orgId: request.org.id,
          ...(query.score ? { score: query.score } : {}),
          page: {
            ...(query.spaceKey ? { space: { key: query.spaceKey } } : {}),
            OR: [
              { status: "draft" as const },
              {
                docSource: {
                  matches: {
                    some: {
                      orgId: request.org.id,
                      status: { in: [...DISPLAY_TRUSTED_STATUSES] },
                    },
                  },
                },
              },
            ],
          },
        };

        const [items, total, confluenceConn] = await Promise.all([
          prisma.freshnessScore.findMany({
            where,
            skip,
            take: query.pageSize,
            orderBy: { [query.sortBy]: query.order },
            include: {
              page: {
                select: {
                  title: true,
                  confluencePageId: true,
                  status: true,
                  docSourceId: true,
                  space: { select: { key: true, name: true } },
                  // Only `generated` refs are still read here — they carry the
                  // "this page was AI-drafted" flag. Repo badges now come from
                  // DocCodeMatch (trusted statuses only) below.
                  docCodeRefs: {
                    where: { refType: "generated" },
                    select: { refType: true },
                    take: 1,
                  },
                },
              },
            },
          }),
          prisma.freshnessScore.count({ where }),
          prisma.confluenceConnection.findUnique({
            where: { orgId: request.org.id },
            select: { siteUrl: true },
          }),
        ]);

        const docSourceIds = items
          .map((it) => it.page.docSourceId)
          .filter((id): id is string => Boolean(id));
        // Fetch ALL matches (any status) so we can expose matchId for the evidence panel,
        // then enforce the trust gate in-memory when deriving repoName. Doing both in one
        // query saves a round-trip vs. splitting trusted-only and matchId queries.
        //
        // S4.1 — also pull DocFreshnessStateTransition rows for these docSources so the
        // dashboard's "stale since" badge can read the actual state-flip timestamp
        // (FreshnessScore.createdAt lies whenever a re-compute happens without a
        // state change). The transitions table is append-only; for the dashboard
        // list we want the MOST RECENT transition per docSource.
        const [freshnessStates, matches, transitions, openProposals] = docSourceIds.length
          ? await Promise.all([
              prisma.docFreshnessState.findMany({
                where: { orgId: request.org.id, docSourceId: { in: docSourceIds } },
                select: {
                  docSourceId: true,
                  state: true,
                  reason: true,
                  // S4.1 — evidence pointer arrays for the trigger summary + hover preview
                  evidenceEventIds: true,
                  evidenceSignalIds: true,
                },
              }),
              prisma.docCodeMatch.findMany({
                where: {
                  orgId: request.org.id,
                  docSourceId: { in: docSourceIds },
                },
                // S4.1 — surface score (0-100) as matchConfidence on the response;
                // the dashboard chip needs it to render `auto-link 0.62 ⚠`.
                select: {
                  id: true,
                  docSourceId: true,
                  status: true,
                  score: true,
                  repoId: true,
                  repo: { select: { name: true } },
                },
              }),
              prisma.docFreshnessStateTransition.findMany({
                where: { orgId: request.org.id, docSourceId: { in: docSourceIds } },
                orderBy: { transitionedAt: "desc" },
                select: { docSourceId: true, toState: true, transitionedAt: true },
              }),
              // Pages with at least one OPEN DocUpdateProposal can't honestly
              // display as Fresh — there's demonstrated drift the doc hasn't
              // absorbed. We surface this as `hasOpenProposal` so the
              // dashboard hook can promote the badge to "drifting" without
              // contradicting the Review queue.
              prisma.docUpdateProposal.findMany({
                where: {
                  orgId: request.org.id,
                  status: "open",
                  match: { docSourceId: { in: docSourceIds } },
                },
                select: { match: { select: { docSourceId: true } } },
              }),
            ])
          : [[], [], [], []];
        const stateByDocSourceId = new Map(
          freshnessStates.map((s) => [
            s.docSourceId,
            { state: s.state, reason: s.reason, evidenceEventIds: s.evidenceEventIds, evidenceSignalIds: s.evidenceSignalIds },
          ]),
        );
        // The (orgId, docSourceId) compound unique on DocCodeMatch already
        // makes this a 1:1 mapping; the dedupe-on-insert is defensive only
        // (cheaper than a second round-trip if a duplicate ever leaks in).
        const matchByDocSourceId = new Map<string, { id: string; status: MatchStatus; score: number | null; repoId: string | null; repoName: string | null }>();
        for (const m of matches) {
          if (matchByDocSourceId.has(m.docSourceId)) continue;
          matchByDocSourceId.set(m.docSourceId, {
            id: m.id,
            status: m.status,
            score: m.score,
            repoId: m.repoId,
            repoName: m.repo?.name ?? null,
          });
        }
        // The transitions are pre-sorted DESC; keep only the first hit per docSource.
        const latestTransitionByDocSourceId = new Map<string, { toState: string; transitionedAt: Date }>();
        for (const t of transitions) {
          if (latestTransitionByDocSourceId.has(t.docSourceId)) continue;
          latestTransitionByDocSourceId.set(t.docSourceId, {
            toState: t.toState,
            transitionedAt: t.transitionedAt,
          });
        }

        // docSourceIds with at least one open proposal — O(1) lookup per row.
        const openProposalDocSourceIds = new Set<string>();
        for (const p of openProposals) {
          if (p.match?.docSourceId) openProposalDocSourceIds.add(p.match.docSourceId);
        }

        // S4.1 — resolve top-N evidence rows for triggerSummary + hover preview.
        // We cap per docSource and globally to keep the payload bounded.
        const TOP_EVIDENCE_PER_DOC = 3;
        const allEventIds: string[] = [];
        const allSignalIds: string[] = [];
        for (const dfs of freshnessStates) {
          for (const id of (dfs.evidenceEventIds ?? []).slice(0, TOP_EVIDENCE_PER_DOC)) allEventIds.push(id);
          for (const id of (dfs.evidenceSignalIds ?? []).slice(0, TOP_EVIDENCE_PER_DOC)) allSignalIds.push(id);
        }
        const [evidenceEvents, evidenceSignals] = await Promise.all([
          allEventIds.length > 0
            ? prisma.repoChangeEvent.findMany({
                where: { id: { in: allEventIds }, orgId: request.org.id },
                select: {
                  id: true,
                  commitSha: true,
                  commitHeadline: true,
                  // P1.1 (Impact-2 follow-up) — commitKind is already parsed
                  // at webhook-ingest time (P2.8) and persisted on this row.
                  // Surfacing it here means the client no longer needs to
                  // re-parse the commit headline with its own regex — see
                  // antatlas-api/docs/backlog/impact-commit-type-flow-audit.md.
                  commitKind: true,
                  authorLogin: true,
                  authorName: true,
                  authoredAt: true,
                  repo: { select: { name: true, fullName: true } },
                  // Impact-1 — join per-file change signals so the dashboard's
                  // Impact column has real file paths + count. Capped at 20
                  // per event to bound the payload — anything larger is
                  // surfaced via the per-page detail endpoint or a future
                  // /api/v1/events/:id/files audit view.
                  fileSignals: {
                    select: { filePath: true },
                    take: 20,
                  },
                },
              })
            : Promise.resolve([] as Array<{
                id: string; commitSha: string; commitHeadline: string | null;
                commitKind: string | null;
                authorLogin: string | null; authorName: string | null; authoredAt: Date;
                repo: { name: string; fullName: string };
                fileSignals: { filePath: string }[];
              }>),
          allSignalIds.length > 0
            ? prisma.specChangeSignal.findMany({
                where: { id: { in: allSignalIds }, orgId: request.org.id },
                select: { id: true, changeType: true, pointer: true },
              })
            : Promise.resolve([] as Array<{ id: string; changeType: MatchStatus | string; pointer: string }>),
        ]);
        const eventById = new Map(evidenceEvents.map((e) => [e.id, e]));
        const signalById = new Map(evidenceSignals.map((s) => [s.id, s]));

        // CODEOWNERS rules for every repo referenced on this page of results.
        // Resolved at query time (not pre-joined per-file at ingest) because
        // CODEOWNERS drifts independently of the file commits and the per-
        // page match volume is small. Empty when no matched repos.
        const repoIdsForOwners = [
          ...new Set(
            [...matchByDocSourceId.values()]
              .map((m) => m.repoId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        const codeownerRows = repoIdsForOwners.length
          ? await prisma.repoCodeowner.findMany({
              where: { repoId: { in: repoIdsForOwners } },
              orderBy: { ruleOrder: "asc" },
              select: { repoId: true, pattern: true, owners: true },
            })
          : [];
        const rulesByRepoId = new Map<string, CodeownersRule[]>();
        for (const row of codeownerRows) {
          const arr = rulesByRepoId.get(row.repoId);
          if (arr) arr.push({ pattern: row.pattern, owners: row.owners });
          else rulesByRepoId.set(row.repoId, [{ pattern: row.pattern, owners: row.owners }]);
        }

        const siteUrl = confluenceConn?.siteUrl ?? "";

        return reply.send({
          items: items.map((item) => {
            const dfs = item.page.docSourceId ? stateByDocSourceId.get(item.page.docSourceId) : undefined;
            const match = item.page.docSourceId ? matchByDocSourceId.get(item.page.docSourceId) : undefined;
            const latestTransition = item.page.docSourceId ? latestTransitionByDocSourceId.get(item.page.docSourceId) : undefined;
            // Trust gate: only auto_linked/confirmed matches surface a repo badge.
            const repoName =
              match && isDisplayTrusted(match.status) ? match.repoName : null;

            // S4.1 — resolve this row's top evidence + build a server-side
            // triggerSummary one-liner. The frontend renders the string
            // verbatim so the wording is centralised here.
            const topEventIds = (dfs?.evidenceEventIds ?? []).slice(0, 3);
            const topSignalIds = (dfs?.evidenceSignalIds ?? []).slice(0, 3);
            const topEvents = topEventIds
              .map((id) => eventById.get(id))
              .filter((e): e is NonNullable<typeof e> => Boolean(e));
            const topSignals = topSignalIds
              .map((id) => signalById.get(id))
              .filter((s): s is NonNullable<typeof s> => Boolean(s));
            const triggerSummary = buildTriggerSummary(topEvents, topSignals);

            // Per-file CODEOWNERS resolution: walk every file touched by the
            // row's top events, look up its owners against the repo's parsed
            // rules (last-rule-wins), union case-insensitively while preserving
            // first-seen casing. Strip a leading `@` for display.
            const repoRules = match?.repoId ? rulesByRepoId.get(match.repoId) ?? [] : [];
            let codeowners: string[] | undefined;
            if (repoRules.length > 0) {
              const ownerDisplay = new Map<string, string>();
              const addOwner = (raw: string) => {
                const display = raw.startsWith("@") ? raw.slice(1) : raw;
                const key = display.toLowerCase();
                if (!ownerDisplay.has(key)) ownerDisplay.set(key, display);
              };
              for (const e of topEvents) {
                for (const sig of e.fileSignals) {
                  for (const raw of resolveOwners(repoRules, sig.filePath)) addOwner(raw);
                }
              }
              // `fresh` rows have no evidence events (by design — nothing to
              // highlight when the doc is up-to-date). Without file evidence
              // the file loop above contributes nothing, so fall back to the
              // catch-all `*` rule's owners as repo-level defaults.
              if (ownerDisplay.size === 0) {
                const catchAll = repoRules.find((r) => r.pattern === "*");
                if (catchAll) for (const raw of catchAll.owners) addOwner(raw);
              }
              if (ownerDisplay.size > 0) {
                codeowners = [...ownerDisplay.values()].sort();
              }
            }

            return {
              id: item.id,
              pageId: item.pageId,
              pageTitle: item.page.title,
              confluencePageId: item.page.confluencePageId,
              score: item.score,
              state: dfs?.state ?? null,
              reason: dfs?.reason ?? null,
              // S5 — true when any DocUpdateProposal on this page is `open`.
              // The dashboard hook uses this to promote a "fresh" badge to
              // "drifting" so the table never contradicts the Review queue.
              hasOpenProposal: item.page.docSourceId
                ? openProposalDocSourceIds.has(item.page.docSourceId)
                : false,
              staleDays: item.staleDays,
              spaceKey: item.page.space.key,
              spaceName: item.page.space.name,
              matchId: match?.id ?? null,
              matchStatus: match?.status ?? null,
              // S4.1 — matchConfidence is DocCodeMatch.score on a 0-100
              // scale. Frontend renders the chip ("auto-link 0.62 ⚠") by
              // dividing by 100. null when no match is attached.
              matchConfidence: match?.score ?? null,
              repoName,
              ...(codeowners ? { codeowners } : {}),
              isAiGenerated: item.page.docCodeRefs.some((r) => r.refType === "generated"),
              isDraft: item.page.status === "draft",
              siteUrl,
              docLastUpdatedAt: item.docLastUpdatedAt?.toISOString() ?? null,
              codeLastChangedAt: item.codeLastChangedAt?.toISOString() ?? null,
              computedAt: item.computedAt.toISOString(),
              // S4.1 — accurate "stale since" timestamp sourced from the
              // append-only transition log, not from FreshnessScore.createdAt.
              transitionedAt: latestTransition?.transitionedAt.toISOString() ?? null,
              triggerSummary,
              topEvidence: {
                events: topEvents.map((e) => ({
                  id: e.id,
                  commitSha: e.commitSha,
                  commitHeadline: e.commitHeadline,
                  // P1.1 — server-parsed commit kind (`feat`/`fix`/...).
                  // The client uses this in preference to its own regex
                  // re-parse, eliminating the cross-layer regex divergence
                  // documented in docs/system-designs/impact-commit-type-flow.md.
                  commitKind: e.commitKind,
                  authorLogin: e.authorLogin,
                  authorName: e.authorName,
                  authoredAt: e.authoredAt.toISOString(),
                  repoName: e.repo.name,
                  // Impact-1 — `repoFullName` (owner/repo) lets the frontend
                  // build a commit URL without a second fetch. `repoName`
                  // (just basename) stays for back-compat.
                  repoFullName: e.repo.fullName,
                  filesChanged: e.fileSignals.map((s) => s.filePath),
                })),
                signals: topSignals.map((s) => ({
                  id: s.id,
                  changeType: s.changeType,
                  pointer: s.pointer,
                })),
              },
            };
          }),
          total,
          page: query.page,
          pageSize: query.pageSize,
          hasMore: skip + items.length < total,
        });
      },
    );

    // GET /api/v1/freshness/undocumented — repos/services with no Confluence doc linked
    app.get("/api/v1/freshness/undocumented", async (request, reply) => {
      // Item 2 — Coverage-gap dismissals exclude rows the reviewer has
      // explicitly silenced. Fetch once at the top so every kind's
      // listing can intersect against it without a second round-trip.
      const dismissals = await prisma.coverageGapDismissal.findMany({
        where: { orgId: request.org.id },
        select: { kind: true, subjectId: true },
      });
      const dismissedRepoIds = new Set(
        dismissals.filter((d) => d.kind === "repo").map((d) => d.subjectId),
      );
      const dismissedSpaceIds = new Set(
        dismissals.filter((d) => d.kind === "space").map((d) => d.subjectId),
      );

      // Fetch service nodes first — needed for both exclusion and response mapping
      const allServiceNodes = await prisma.serviceNode.findMany({
        where: { orgId: request.org.id },
        select: { id: true, repoId: true, metadata: true },
      });

      // Find repoIds that are already documented (have at least one DocCodeRef)
      const documentedRefs = await prisma.docCodeRef.findMany({
        where: { repoId: { not: null }, page: { space: { orgId: request.org.id } } },
        select: { repoId: true },
        distinct: ["repoId"],
      });
      const documentedRepoIds = documentedRefs.map((r) => r.repoId).filter(Boolean) as string[];

      // Exclude repos whose doc generation has COMPLETED (status="created").
      // Pending + generating rows DO surface so the user can see "Generating
      // 35%" progress + percentage on the gap row (UndocumentedTable already
      // renders the in-progress state — UndocumentedTable.tsx:236-248). Before
      // this change, the row vanished from the table the moment the user
      // clicked Generate, which looked like the click had failed.
      // Failed/skipped rows also stay visible so the user can retry.
      //
      // Match by repoId directly OR by serviceNodeId→repo (DocGeneration.repoId
      // may be null when ServiceNode.repoId was stale at generation time).
      const completedGenerations = await prisma.docGeneration.findMany({
        where: { orgId: request.org.id, status: { in: ["created"] } },
        select: { repoId: true, serviceNodeId: true },
      });
      const completedDocRepoIds = completedGenerations
        .map((g) => g.repoId)
        .filter(Boolean) as string[];

      const completedServiceNodeIds = new Set(
        completedGenerations.map((g) => g.serviceNodeId).filter(Boolean) as string[]
      );
      const completedDocViaServiceNodeRepoIds = allServiceNodes
        .filter((n) => n.repoId && completedServiceNodeIds.has(n.id))
        .map((n) => n.repoId as string);

      const excludedRepoIds = [...new Set([
        ...documentedRepoIds,
        ...completedDocRepoIds,
        ...completedDocViaServiceNodeRepoIds,
        ...dismissedRepoIds,    // item 2 — explicitly silenced gaps
      ])];

      // Find repos with no DocCodeRef and no active/created generation
      const undocumentedRepos = await prisma.repository.findMany({
        where: {
          orgId: request.org.id,
          ...(excludedRepoIds.length > 0 ? { id: { notIn: excludedRepoIds } } : {}),
        },
        select: { id: true, name: true, fullName: true, language: true },
        orderBy: { name: "asc" },
      });

      const repoIdToServiceNode = new Map(allServiceNodes.map((n) => [n.repoId, n.id]));
      const fullNameToServiceNode = new Map(
        allServiceNodes.map((n) => {
          const meta = n.metadata as Record<string, unknown> | null;
          return [meta?.repoFullName as string | undefined, n.id];
        }).filter(([k]) => k != null) as [string, string][]
      );

      // P3 — Coverage gaps: `space` kind, with flavor sub-typing.
      //
      // Two structurally distinct flavors of "uncovered space":
      //   • `structural` — no DocCodeMatch rows at all on any page in
      //     the space (or all matches are terminal: rejected/deferred).
      //     The engine never had an anchor to triage. Operator's job:
      //     dismiss as out-of-scope or generate/link manually.
      //   • `triage_backlog` — at least one page has DocCodeMatch with
      //     status='unmapped' or 'needs_review'. The engine attempted
      //     anchors and the reviewer hasn't ratified yet — the actual
      //     work lives on the Review queue. The space surface is a
      //     macro rollup; clicking through deep-links to the queue
      //     filtered to just this space.
      //
      // A space with ≥1 trusted match (auto_linked/confirmed) is
      // "covered" and doesn't surface at all — same as before.
      //
      // The two flavors fix the cognitive collision a reviewer would
      // otherwise hit: same root problem (no trusted link) appearing
      // on Coverage gaps AND Review queue with no relationship shown.
      // Now the rollup row tells you what flavor of attention is
      // needed, with cross-link metadata when triage applies.
      const allSpaces = await prisma.confluenceSpace.findMany({
        where: { orgId: request.org.id },
        select: { id: true, confluenceSpaceId: true, key: true, name: true },
      });

      let coveredSpaceIds: Set<string> = new Set();
      // Map from spaceId → count of pending (unmapped/needs_review)
      // matches in the space. Triage-backlog spaces' UI shows this
      // count as a "N to review" badge that must equal the row count
      // the user sees after the deeplink lands on the Review queue —
      // i.e., we count DocCodeMatch rows, not pages. Counting pages
      // (1 page × 3 matches → count=1) would surface a "Review 1"
      // badge that takes the user to a 3-row queue.
      const pendingCountBySpaceId = new Map<string, number>();
      if (allSpaces.length > 0) {
        const [coveredPages, pendingMatches] = await Promise.all([
          prisma.confluencePage.findMany({
            where: {
              space: { orgId: request.org.id },
              docSource: {
                matches: {
                  some: {
                    orgId: request.org.id,
                    status: { in: [...DISPLAY_TRUSTED_STATUSES] },
                  },
                },
              },
            },
            select: { spaceId: true },
            distinct: ["spaceId"],
          }),
          // Pending = engine attempted, reviewer hasn't ratified.
          // Includes `auto_linked` (engine's high-confidence guess that
          // still requires human Confirm — see queueBuckets.ts) so the
          // coverage-gaps surface stays consistent with the stricter
          // trust gate: a space whose only matches are auto_linked is
          // not "covered" yet. Excludes terminal statuses (rejected /
          // deferred) — those mean the reviewer actively decided not
          // to link.
          //
          // Querying DocCodeMatch directly (vs. ConfluencePage with a
          // `some` filter) so the row count matches what the deeplink
          // returns — see comment above on count semantics.
          prisma.docCodeMatch.findMany({
            where: {
              orgId: request.org.id,
              status: { in: ["unmapped", "needs_review", "auto_linked"] },
              docSource: {
                confluencePage: {
                  space: { orgId: request.org.id },
                },
              },
            },
            select: {
              docSource: {
                select: {
                  confluencePage: { select: { spaceId: true } },
                },
              },
            },
          }),
        ]);
        coveredSpaceIds = new Set(coveredPages.map((p) => p.spaceId));
        for (const m of pendingMatches) {
          const sid = m.docSource?.confluencePage?.spaceId;
          if (sid) {
            pendingCountBySpaceId.set(
              sid,
              (pendingCountBySpaceId.get(sid) ?? 0) + 1,
            );
          }
        }
      }
      // A space surfaces as a coverage gap whenever it has pending
      // triage work, regardless of whether some unrelated page in the
      // same space happens to have a trusted match. The earlier rule
      // ("≥1 trusted match → covered → hidden") wrongly hid spaces
      // where a single auto-generated technical doc anchored to one
      // repo while 4 other pages still needed triage. The right rule:
      //   • surface if pending > 0 (regardless of trusted) — the
      //     reviewer has work to do here.
      //   • surface if pending = 0 and trusted = 0 — truly empty
      //     space, structural gap.
      //   • hide only when pending = 0 and trusted ≥ 1 — fully
      //     covered, no triage left.
      // Dismissed spaces are always hidden (explicit user intent).
      const gapSpaces = allSpaces.filter((s) => {
        if (dismissedSpaceIds.has(s.id)) return false;
        const pending = pendingCountBySpaceId.get(s.id) ?? 0;
        if (pending > 0) return true;
        return !coveredSpaceIds.has(s.id);
      });

      // Surface site URL on space rows so the frontend can render a
      // direct "Open in Confluence" link without a second round-trip.
      const confluenceConn = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
        select: { siteUrl: true },
      });
      const siteUrl = confluenceConn?.siteUrl ?? null;

      const repoItems = undocumentedRepos.map((repo) => ({
        // P3 — coverage gap discriminator. See coverage-gaps roadmap
        // (`docs/backlog/coverage-gaps-pilot.md`).
        kind: "repo" as const,
        id: repo.id,
        name: repo.name,
        fullName: repo.fullName,
        language: repo.language,
        serviceNodeId:
          repoIdToServiceNode.get(repo.id) ??
          fullNameToServiceNode.get(repo.fullName) ??
          null,
      }));

      const spaceItems = gapSpaces.map((space) => {
        const pendingCount = pendingCountBySpaceId.get(space.id) ?? 0;
        const flavor: "structural" | "triage_backlog" =
          pendingCount > 0 ? "triage_backlog" : "structural";
        return {
          kind: "space" as const,
          id: space.id,
          // `name` is the human-readable space name; `fullName` follows
          // the same convention as repo rows (more specific identifier).
          name: space.name,
          fullName: `${space.key} · ${space.name}`,
          language: null,
          serviceNodeId: null,
          // space-specific: enough for the frontend to render a direct
          // "Open in Confluence" link or a Review-queue deep link.
          spaceKey: space.key,
          siteUrl,
          // Flavor + pendingMatchCount drive the row's verb on the
          // frontend: structural rows get "Open in Confluence";
          // triage_backlog rows get "Review N matches" deeplinking
          // to /dashboard/review?status=unmapped&spaceId=:id.
          flavor,
          pendingMatchCount: pendingCount,
        };
      });

      return reply.send({
        services: [...repoItems, ...spaceItems],
      });
    });

    // ─── Coverage-gap dismissals (item 2) ──────────────────────────
    //
    // POST: dismiss a coverage gap so it stops surfacing on the
    // listing. The body's kind discriminator must match the API's
    // CoverageGapKind enum. Idempotent: re-dismissing the same
    // (kind, subjectId) is a no-op upsert.
    //
    // DELETE: undismiss a previously-dismissed gap so it surfaces
    // again. Returns 200 even if no row existed (idempotent).
    //
    // No subject-existence validation here — a dismissal that points
    // at a repo/space that was later deleted is harmless. The listing
    // query never finds a match for an orphan dismissal so it costs
    // nothing.

    const dismissBodySchema = z.object({
      kind: z.enum(["repo", "spec", "space", "service_node"]),
      subjectId: z.string().min(1),
      reason: z.string().max(500).optional(),
    });

    app.post<{ Body: z.infer<typeof dismissBodySchema> }>(
      "/api/v1/freshness/coverage-gaps/dismiss",
      async (request, reply) => {
        const body = dismissBodySchema.parse(request.body);
        const userId = (request as { userId?: string }).userId;
        if (!userId) {
          return reply.code(401).send({ error: "Unauthorized" });
        }
        await prisma.coverageGapDismissal.upsert({
          where: {
            orgId_kind_subjectId: {
              orgId: request.org.id,
              kind: body.kind,
              subjectId: body.subjectId,
            },
          },
          create: {
            orgId: request.org.id,
            kind: body.kind,
            subjectId: body.subjectId,
            reason: body.reason ?? null,
            dismissedByClerkUserId: userId,
          },
          update: {
            // Re-dismiss updates the actor + timestamp so the audit
            // trail reflects the latest decision-maker, but doesn't
            // overwrite the original reason unless a new one is given.
            dismissedByClerkUserId: userId,
            dismissedAt: new Date(),
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
          },
        });
        return reply.code(202).send({ status: "dismissed" });
      },
    );

    app.delete<{ Params: { kind: string; subjectId: string } }>(
      "/api/v1/freshness/coverage-gaps/dismiss/:kind/:subjectId",
      async (request, reply) => {
        const { kind, subjectId } = request.params;
        const parsed = dismissBodySchema.shape.kind.safeParse(kind);
        if (!parsed.success) {
          return reply.code(400).send({ error: "Invalid kind" });
        }
        await prisma.coverageGapDismissal.deleteMany({
          where: { orgId: request.org.id, kind: parsed.data, subjectId },
        });
        return reply.code(200).send({ status: "undismissed" });
      },
    );

    // POST /api/v1/freshness/refresh — re-ingest Confluence and recompute freshness
    app.post("/api/v1/freshness/refresh", { preHandler: requireRole("Approver") }, async (request, reply) => {
      const confluence = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
        select: { id: true },
      });
      if (!confluence) return reply.code(400).send({ error: "No Confluence connection found" });

      // Atomic claim: only the request that flips the row from a terminal stage wins.
      // updateMany with a status-guard where clause closes the TOCTOU window between
      // "is in flight?" and "set in flight" — concurrent clicks see count=0 and bail.
      // T11: a worker crash can leave syncStage stuck in an in-flight state forever.
      // Allow takeover if the in-flight claim is older than STUCK_SYNC_AFTER_MS so a
      // dead sync doesn't permanently block refreshes. Worker startup also runs
      // reapStuckSyncs (B5.9) using the same threshold so the dashboard recovers
      // even when the user never opens the refresh path.
      const stuckBefore = new Date(Date.now() - STUCK_SYNC_AFTER_MS);
      const claim = await prisma.confluenceConnection.updateMany({
        where: {
          orgId: request.org.id,
          OR: [
            { syncStage: { notIn: ["ingesting", "linking", "computing"] } },
            {
              syncStage: { in: ["ingesting", "linking", "computing"] },
              syncStartedAt: { lt: stuckBefore },
            },
          ],
        },
        data: {
          syncStage: "ingesting",
          syncStartedAt: new Date(),
          syncFinishedAt: null,
          syncError: null,
          // Clear the previous drop visibility — a successful retry should
          // make the banner disappear; if THIS run also drops, the worker's
          // onDropped callback will set them again.
          syncDroppedAt: null,
          syncDroppedReason: null,
          // P1 progress + cancel (2026-05-14): every refresh starts with
          // a clean slate so worker-side cancel checks only see cancels
          // requested DURING this run.
          syncCancelRequestedAt: null,
          syncPageTotal: null,
          syncPageProcessed: null,
        },
      });

      if (claim.count === 0) {
        const current = await prisma.confluenceConnection.findUnique({
          where: { orgId: request.org.id },
          select: { syncStage: true, syncStartedAt: true },
        });
        return reply.code(200).send({
          status: "already_running",
          startedAt: current?.syncStartedAt ?? null,
          stage: current?.syncStage ?? null,
        });
      }

      await enqueue(
        confluenceQueue,
        JOBS.INGEST_CONFLUENCE,
        { orgId: request.org.id },
        { request },
      );

      // ATL-049 — explicit action log for the freshness refresh trigger.
      // Emit BEFORE the optional GitHub enqueue so we still log on
      // Confluence-only orgs.
      request.log.info(
        { action: "freshness.refresh", orgId: request.org.id },
        "Freshness refresh requested",
      );

      // S1.1 — Refresh = full refresh. Also enqueue GitHub ingest so a
      // user click pulls new commits, not just Confluence pages. Skip
      // silently if the org never connected GitHub; the Confluence
      // refresh still proceeds and the response shape stays unchanged.
      const githubConn = await prisma.gitHubConnection.findUnique({
        where: { orgId: request.org.id },
        select: { installationId: true },
      });
      if (githubConn) {
        // S3.2 — already_running dedup for GitHub. Rapid Refresh clicks
        // each enqueueing a fresh INGEST_REPOS pollute the queue with
        // jobs that all serialize on the same org-lock + exhaust the
        // 9-retry cap. Mirror the Confluence dedup pattern: check for
        // an active org-scoped syncJob first; if found, skip the
        // enqueue. Response shape unchanged (still 202).
        const activeGithubSync = await prisma.syncJob.findFirst({
          where: { orgId: request.org.id, scope: "org", status: "active" },
          select: { id: true },
        });
        if (!activeGithubSync) {
          // Create the syncJob row + pass its id to the worker so
          // /api/v1/github/last-sync's `activeJob.progress` ticks
          // up as repos are walked. Without this, the FreshnessPage
          // stepper sits at "GitHub 0%" for the full ingest even
          // though the worker is actively making progress. Pattern
          // mirrored from the Settings-page "Re-sync GitHub" path
          // (github.ts:254-268), which is the only other writer
          // for this row today.
          const syncJob = await prisma.syncJob.create({
            data: { orgId: request.org.id, scope: "org" },
          });
          const enqueuePayload = {
            orgId: request.org.id,
            installationId: Number(githubConn.installationId),
            syncJobId: syncJob.id,
          };
          validateIngestReposPayload(enqueuePayload);
          await enqueue(githubQueue, JOBS.INGEST_REPOS, enqueuePayload, { request });
        }
      }

      // S3.1 — catch-up freshness recompute. Without this, any commit
      // that was inserted by a prior worker generation (e.g. before a
      // restart, or before S1.5 shipped) never triggers freshness —
      // and the dashboard silently displays stale state. Always-enqueue
      // closes that hole. Delayed 60s so ingest chains land first;
      // runWithOrgLock(DOC_PIPELINE_SCOPE) collapses concurrent runs.
      // No `pageIds` → org-wide recompute over current DB state.
      // Org-wide catch-up compute with no upstream trigger — synthesize
      // an hourly-bucket triggerJobId so rapid Refresh clicks within the
      // same hour collapse, but a fresh hour still fires.
      const refreshTickHour = Math.floor(Date.now() / 3_600_000);
      await enqueue(
        freshnessQueue,
        JOBS.COMPUTE_FRESHNESS,
        { orgId: request.org.id },
        {
          request,
          opts: {
            delay: 60_000,
            jobId: deriveJobId({
              jobName: JOBS.COMPUTE_FRESHNESS,
              orgId: request.org.id,
              triggerJobId: `freshness-refresh-catchup_${refreshTickHour}`,
            }),
          },
        },
      );

      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "confluence.sync.requested",
        metadata: { trigger: "freshness.refresh" },
      });

      return reply.code(202).send({ status: "refresh_started" });
    });

    // M1 — POST /api/v1/freshness/pages/:id/mark-updated
    //
    // Explicit user-attestation that a doc is up-to-date, WITHOUT requiring
    // an actual Confluence-side edit. Bumps `lastUpdatedAt = now()` on the
    // ConfluencePage row and enqueues a targeted COMPUTE_FRESHNESS so the
    // dashboard reflects "Fresh" immediately. Designed for the workflow:
    //
    //   user clicks "Update doc" → opens Confluence editor → publishes →
    //   clicks "Mark as updated" → freshness flips to Fresh.
    //
    // Caveat: the NEXT Confluence ingest will overwrite `lastUpdatedAt`
    // with the page's actual revision timestamp (Confluence is the
    // source of truth). If the user only attested without a real edit,
    // the page falls back to its prior "stale" state on next sync.
    // That's intentional — attestation can't suppress real freshness
    // signals from the underlying source.
    app.post<{ Params: { id: string } }>(
      "/api/v1/freshness/pages/:id/mark-updated",
      async (request, reply) => {
        // Validate the page belongs to this org via the spaces join.
        const page = await prisma.confluencePage.findFirst({
          where: { id: request.params.id, space: { orgId: request.org.id } },
          select: { id: true },
        });
        if (!page) {
          return reply.code(404).send({ error: "Page not found" });
        }

        const now = new Date();
        await prisma.confluencePage.update({
          where: { id: page.id },
          data: { lastUpdatedAt: now },
        });

        // Targeted freshness recompute — pageIds[] keeps the chain
        // narrow so we don't trigger an org-wide rescore for one click.
        await enqueue(
          freshnessQueue,
          JOBS.COMPUTE_FRESHNESS,
          { orgId: request.org.id, pageIds: [page.id] },
          {
            request,
            opts: {
              jobId: deriveJobId({
                jobName: JOBS.COMPUTE_FRESHNESS,
                orgId: request.org.id,
                pageId: page.id,
              }),
            },
          },
        );

        return reply.code(202).send({
          status: "marked_updated",
          lastUpdatedAt: now.toISOString(),
        });
      },
    );

    // POST /api/v1/freshness/refresh/cancel — cooperative cancellation.
    // The worker reads syncCancelRequestedAt at safe boundaries (between
    // chunks / between stages); when set, it flips syncStage="cancelled"
    // and bails BEFORE starting the next chunk. In-flight Claude calls,
    // Confluence fetches, and DB writes COMPLETE — there is no kill
    // signal, just a request to stop after the current step.
    app.post("/api/v1/freshness/refresh/cancel", { preHandler: requireRole("Approver") }, async (request, reply) => {
      const confluence = await prisma.confluenceConnection.findUnique({
        where: { orgId: request.org.id },
        select: { id: true, syncStage: true, syncCancelRequestedAt: true },
      });
      if (!confluence) {
        return reply.code(400).send({ error: "No Confluence connection found" });
      }
      // Only flip the bit when something is actually in-flight — guards
      // against a "cancel a not-running refresh" call from a stale UI tab.
      if (!["ingesting", "linking", "computing"].includes(confluence.syncStage)) {
        return reply.code(200).send({
          status: "noop",
          reason: `syncStage is "${confluence.syncStage}", nothing to cancel`,
        });
      }
      // Zombie reconciliation. `syncStage` reports "ingesting" but the
      // SyncJob row + BullMQ queue + worker may all disagree (the four-
      // source-of-truth problem documented in `reapStuckSyncs.ts`). If
      // no active SyncJob exists for this org, the chain is dead — a
      // cancel signal would pin "Cancelling…" forever because no worker
      // will read it. Reset stage to idle synchronously instead and
      // return 200 so the UI clears its optimistic state. This was the
      // root cause of every "stuck on Cancelling…" incident before
      // 2026-06-08.
      const activeSyncJob = await prisma.syncJob.findFirst({
        where: { orgId: request.org.id, status: "active" },
        select: { id: true },
      });
      if (activeSyncJob == null) {
        await prisma.confluenceConnection.update({
          where: { orgId: request.org.id },
          data: {
            syncStage: "dropped",
            syncFinishedAt: new Date(),
            syncCancelRequestedAt: null,
            syncError: "no live chain — reconciled on cancel",
          },
        });
        request.log.info(
          { orgId: request.org.id, priorStage: confluence.syncStage },
          "cancel.reconciled_zombie",
        );
        return reply.code(200).send({ status: "reconciled" });
      }
      // Idempotent: if cancel was already requested, just acknowledge.
      if (confluence.syncCancelRequestedAt != null) {
        return reply.code(200).send({
          status: "already_requested",
          requestedAt: confluence.syncCancelRequestedAt,
        });
      }
      await prisma.confluenceConnection.update({
        where: { orgId: request.org.id },
        data: { syncCancelRequestedAt: new Date() },
      });
      await recordAuditEvent({
        prisma,
        orgId: request.org.id,
        userId: request.userId ?? null,
        action: "confluence.sync.cancelled",
      });
      return reply.code(202).send({ status: "cancel_requested" });
    });

    // GET /api/v1/freshness/pages/:id
    app.get<{ Params: { id: string } }>(
      "/api/v1/freshness/pages/:id",
      async (request, reply) => {
        const freshnessRow = await prisma.freshnessScore.findFirst({
          where: { pageId: request.params.id, orgId: request.org.id },
          include: {
            page: {
              select: {
                title: true,
                confluencePageId: true,
                docSourceId: true,
                space: { select: { key: true, name: true } },
              },
            },
          },
        });

        if (!freshnessRow) throw new NotFoundError("Freshness score not found");

        const dfs = freshnessRow.page.docSourceId
          ? await prisma.docFreshnessState.findUnique({
              where: {
                orgId_docSourceId: {
                  orgId: request.org.id,
                  docSourceId: freshnessRow.page.docSourceId,
                },
              },
              select: {
                state: true,
                reason: true,
                evidenceEventIds: true,
                evidenceSignalIds: true,
              },
            })
          : null;

        // P3.A.2 — evergreen flag travels alongside the freshness detail so
        // the DetailPanel toggle has its current state without a second
        // round-trip. NULL when the page has no DocSource yet.
        const docSourceMeta = freshnessRow.page.docSourceId
          ? await prisma.docSource.findUnique({
              where: { id: freshnessRow.page.docSourceId },
              select: { id: true, evergreen: true },
            })
          : null;

        // P1.4d — resolve evidence pointer arrays into readable rows. Cap each
        // list at 20 to keep the payload bounded; the UI can paginate or link
        // out to a dedicated audit view if a doc has more.
        const EVIDENCE_CAP = 20;
        const eventIds = (dfs?.evidenceEventIds ?? []).slice(0, EVIDENCE_CAP);
        const signalIds = (dfs?.evidenceSignalIds ?? []).slice(0, EVIDENCE_CAP);

        const [evidenceEvents, evidenceSignals] = await Promise.all([
          eventIds.length > 0
            ? prisma.repoChangeEvent.findMany({
                where: { id: { in: eventIds }, orgId: request.org.id },
                select: {
                  id: true,
                  commitSha: true,
                  ref: true,
                  authorLogin: true,
                  authorName: true,
                  authoredAt: true,
                  prNumber: true,
                  source: true,
                  repo: { select: { fullName: true } },
                  // Impact-1 — same join as the list route, same 20-file cap.
                  fileSignals: {
                    select: { filePath: true },
                    take: 20,
                  },
                },
                orderBy: { authoredAt: "desc" },
              })
            : Promise.resolve([]),
          signalIds.length > 0
            ? prisma.specChangeSignal.findMany({
                where: { id: { in: signalIds }, orgId: request.org.id },
                select: {
                  id: true,
                  changeType: true,
                  pointer: true,
                  eventId: true,
                  // Normalized ≤2KB before/after fragments; surfaced in the
                  // freshness detail drawer so reviewers can see exactly what
                  // the contract was vs what it became, not just the verdict.
                  before: true,
                  after: true,
                  event: {
                    select: {
                      commitSha: true,
                      authoredAt: true,
                      authorLogin: true,
                      authorName: true,
                      prNumber: true,
                      repo: { select: { fullName: true } },
                    },
                  },
                },
                orderBy: { createdAt: "desc" },
              })
            : Promise.resolve([]),
        ]);

        return reply.send({
          id: freshnessRow.id,
          pageId: freshnessRow.pageId,
          pageTitle: freshnessRow.page.title,
          confluencePageId: freshnessRow.page.confluencePageId,
          score: freshnessRow.score,
          state: dfs?.state ?? null,
          reason: dfs?.reason ?? null,
          staleDays: freshnessRow.staleDays,
          spaceKey: freshnessRow.page.space.key,
          spaceName: freshnessRow.page.space.name,
          docLastUpdatedAt: freshnessRow.docLastUpdatedAt?.toISOString() ?? null,
          codeLastChangedAt: freshnessRow.codeLastChangedAt?.toISOString() ?? null,
          changeSummary: freshnessRow.changeSummary,
          computedAt: freshnessRow.computedAt.toISOString(),
          // P3.A.2 — evergreen toggle in the DetailPanel needs both fields.
          docSourceId: docSourceMeta?.id ?? null,
          evergreen: docSourceMeta?.evergreen ?? false,
          // P1.4d — per-decision evidence: which RepoChangeEvent / SpecChangeSignal
          // rows backed the freshness state. The UI renders a "this is stale because"
          // bullet list from these.
          evidence: {
            events: evidenceEvents.map((e) => ({
              id: e.id,
              commitSha: e.commitSha,
              ref: e.ref,
              authorLogin: e.authorLogin,
              authorName: e.authorName,
              authoredAt: e.authoredAt.toISOString(),
              prNumber: e.prNumber,
              source: e.source,
              repoFullName: e.repo.fullName,
              // Impact-1 — file paths joined from ChangedFileSignal (capped 20).
              filesChanged: e.fileSignals.map((s) => s.filePath),
            })),
            signals: evidenceSignals.map((s) => ({
              id: s.id,
              changeType: s.changeType,
              pointer: s.pointer,
              eventId: s.eventId,
              before: s.before ?? null,
              after: s.after ?? null,
              commitSha: s.event.commitSha,
              authoredAt: s.event.authoredAt.toISOString(),
              authorLogin: s.event.authorLogin,
              authorName: s.event.authorName,
              prNumber: s.event.prNumber,
              repoFullName: s.event.repo.fullName,
            })),
            truncated: {
              events: (dfs?.evidenceEventIds?.length ?? 0) > EVIDENCE_CAP,
              signals: (dfs?.evidenceSignalIds?.length ?? 0) > EVIDENCE_CAP,
            },
          },
        });
      },
    );
  });
}
