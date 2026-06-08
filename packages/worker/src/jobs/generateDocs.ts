import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { GenerateDocsPayloadSchema, type GenerateDocsPayload } from "@antatlas/shared";
import {
  getValidToken,
  searchPageByTitle,
  createPage,
} from "../integrations/confluence.client.js";
import {
  getInstallationToken,
  getFileContent,
} from "../integrations/github.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";
import { JOBS, decide, resolveFreshnessConfig } from "@antatlas/shared";
import {
  DOC_GENERATION_SYSTEM_PROMPT,
  DOC_SECTION_PROMPTS,
  makeExtendedRoleCaller,
} from "../integrations/claude.client.js";
import { PrismaUsageRecorder } from "../integrations/metered.js";
import { persistMatchDecision } from "../matching/persistMatchDecision.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("generateDocs");

const SECTION_ORDER = [
  "overview",
  "architecture",
  "tech_stack",
  "getting_started",
  "feature_flow",
  "api_surface",
  "data_model",
  "deployment",
  "configuration",
  "observability",
  "known_limitations",
] as const;

const SECTION_TITLES: Record<string, string> = {
  overview: "Overview",
  architecture: "Architecture",
  tech_stack: "Tech Stack",
  getting_started: "Getting Started",
  feature_flow: "Feature Flow",
  api_surface: "API Surface",
  data_model: "Data Model",
  deployment: "Deployment",
  configuration: "Configuration",
  observability: "Observability",
  known_limitations: "Known Limitations",
};

// Detect manifest/config file based on language
function getManifestFiles(language: string | null): string[] {
  switch (language?.toLowerCase()) {
    case "typescript":
    case "javascript":
      return ["package.json", "tsconfig.json"];
    case "go":
      return ["go.mod"];
    case "python":
      return ["pyproject.toml", "requirements.txt", "setup.py"];
    case "rust":
      return ["Cargo.toml"];
    case "java":
      return ["pom.xml", "build.gradle"];
    default:
      return ["package.json"];
  }
}

// Detect entry point files based on language
function getEntryPointFiles(language: string | null): string[] {
  switch (language?.toLowerCase()) {
    case "typescript":
    case "javascript":
      return ["src/index.ts", "src/main.ts", "src/app.ts", "src/server.ts", "index.ts"];
    case "go":
      return ["main.go", "cmd/main.go"];
    case "python":
      return ["main.py", "app.py", "src/main.py", "__main__.py"];
    case "rust":
      return ["src/main.rs", "src/lib.rs"];
    default:
      return ["src/index.ts", "index.ts"];
  }
}

const DELAY_BETWEEN_SECTIONS_MS = 7000;
const DELAY_BETWEEN_PAGES_MS = 1000;

export async function process(job: Job<GenerateDocsPayload>) {
  const logger = sharedLogger("generateDocs", job);
  GenerateDocsPayloadSchema.parse(job.data); // ATL-016
  const { orgId, spaceId, parentPageId, serviceNodeIds } = job.data;
  // Default to dry-run so doc generation never publishes to Confluence implicitly.
  // Callers must opt in with dryRun=false to actually write a page.
  const dryRun = job.data.dryRun !== false;
  logger.info({ orgId, spaceId, dryRun }, "Starting doc generation");

  const callDocgenClaude = makeExtendedRoleCaller(
    "docgen",
    { orgId, recorder: new PrismaUsageRecorder(prisma), jobId: job.id },
    4096,
  );

  // P2.10 — refuse the entire job when the org has opted out of LLM
  // features. Generation IS the LLM; there is no deterministic fallback.
  // Mark every requested DocGeneration record as failed so the dashboard
  // shows the reason instead of leaving them in "pending" forever.
  const orgSettings = await prisma.organizationSettings.findUnique({ where: { orgId } });
  const cfg = resolveFreshnessConfig(orgSettings);
  if (cfg.noLLMMode) {
    logger.info({ orgId }, "noLLMMode enabled — refusing doc generation");
    if (serviceNodeIds && serviceNodeIds.length > 0) {
      const nodes = await prisma.serviceNode.findMany({
        where: { orgId, id: { in: serviceNodeIds } },
        select: { name: true },
      });
      for (const node of nodes) {
        const title = `${node.name} — Technical Documentation`;
        await prisma.docGeneration.upsert({
          where: { orgId_title: { orgId, title } },
          create: { orgId, title, status: "failed", error: "LLM disabled (Settings → No-LLM mode)" },
          update: { status: "failed", error: "LLM disabled (Settings → No-LLM mode)" },
        });
      }
    }
    return;
  }

  // Load target Confluence space
  const space = await prisma.confluenceSpace.findUnique({ where: { id: spaceId } });
  if (!space) throw new Error(`Confluence space ${spaceId} not found`);
  if (space.orgId !== orgId) throw new Error(`Space ${spaceId} does not belong to org ${orgId}`);

  // Get Confluence token and verify write scopes
  const { token: confluenceToken, cloudId } = await getValidToken(orgId);

  const confluenceConn = await prisma.confluenceConnection.findUnique({ where: { orgId } });
  if (!confluenceConn) throw new Error("No Confluence connection for this org");
  if (!confluenceConn.scopes.includes("write:page:confluence")) {
    throw new Error(
      "Confluence write permissions required. Please reconnect Confluence in Settings to grant write access.",
    );
  }

  // Load service nodes first so we can write pending records before any external calls
  const serviceNodes = await prisma.serviceNode.findMany({
    where: {
      orgId,
      ...(serviceNodeIds && serviceNodeIds.length > 0 ? { id: { in: serviceNodeIds } } : {}),
    },
  });

  logger.info({ orgId, serviceCount: serviceNodes.length }, "Processing service nodes");

  // Write pending records immediately so the UI can show progress.
  // Resolve repoId via fallback so the undocumented filter can exclude this repo even when
  // ServiceNode.repoId is stale or null.
  for (const node of serviceNodes) {
    const title = `${node.name} \u2014 Technical Documentation`;
    let repoId = node.repoId;
    if (!repoId) {
      const meta = node.metadata as Record<string, unknown> | null;
      const repoFullName = meta?.repoFullName as string | undefined;
      if (repoFullName) {
        const repo = await prisma.repository.findFirst({ where: { fullName: repoFullName, orgId } });
        repoId = repo?.id ?? null;
      }
    }
    await prisma.docGeneration.upsert({
      where: { orgId_title: { orgId, title } },
      create: { orgId, serviceNodeId: node.id, repoId, spaceId, title, status: "pending" },
      update: { status: "pending", progress: 0, repoId: repoId ?? undefined, error: null },
    });
  }

  // Get GitHub token — mark all pending as failed if this fails
  const githubConn = await prisma.gitHubConnection.findUnique({ where: { orgId } });
  if (!githubConn) {
    const err = "No GitHub connection for this org";
    for (const node of serviceNodes) {
      const title = `${node.name} \u2014 Technical Documentation`;
      await prisma.docGeneration.update({ where: { orgId_title: { orgId, title } }, data: { status: "failed", error: err } });
    }
    throw new Error(err);
  }

  let githubToken: string;
  try {
    githubToken = await getInstallationToken(Number(githubConn.installationId));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err: message }, "Failed to get GitHub token — marking all pending as failed");
    for (const node of serviceNodes) {
      const title = `${node.name} \u2014 Technical Documentation`;
      await prisma.docGeneration.update({ where: { orgId_title: { orgId, title } }, data: { status: "failed", error: `GitHub auth failed: ${message}` } });
    }
    throw err;
  }

  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const node of serviceNodes) {
    const title = `${node.name} \u2014 Technical Documentation`;

    try {
      // Check if we already have a recent generation
      const existingGen = await prisma.docGeneration.findUnique({
        where: { orgId_title: { orgId, title } },
      });

      if (existingGen?.status === "created" && existingGen.updatedAt > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)) {
        logger.info({ title }, "Skipping — recently generated");
        skipped++;
        continue;
      }

      // Check if a page already exists in Confluence (manually created)
      const existingPage = await searchPageByTitle(cloudId, space.confluenceSpaceId, title, confluenceToken);
      if (existingPage && !existingGen) {
        await prisma.docGeneration.update({
          where: { orgId_title: { orgId, title } },
          data: { status: "skipped" },
        });
        logger.info({ title }, "Skipping — page already exists in Confluence");
        skipped++;
        continue;
      }

      // Mark as generating
      await prisma.docGeneration.update({
        where: { orgId_title: { orgId, title } },
        data: { status: "generating", progress: 0, error: null },
      });

      // Gather source material
      const sourceMaterial = await gatherSourceMaterial(node, githubToken, {
        orgId,
        jobId: String(job.id ?? ""),
      });

      // Generate each section via Claude
      const sections: string[] = [];
      const totalSections = SECTION_ORDER.length;
      for (let i = 0; i < totalSections; i++) {
        const sectionKey = SECTION_ORDER[i];
        const sectionPrompt = DOC_SECTION_PROMPTS[sectionKey];
        if (!sectionPrompt) continue;

        const userMessage = `## Service: ${node.name}

## Source Material
${sourceMaterial}

## Task
${sectionPrompt}`;

        // Win #15b — doc-section generation is a "drafter"-class task (long
        // structured XHTML output), so it reuses the drafter model. Role
        // tag "docgen" so AiUsageEvent breakdown counts it separately
        // from the proposal-drafter for cost attribution.
        const content = await callDocgenClaude(
          DOC_GENERATION_SYSTEM_PROMPT,
          userMessage,
        );
        sections.push(`<h1>${SECTION_TITLES[sectionKey]}</h1>\n${content}`);

        // Update progress after each section (reserve last 10% for page creation)
        const progress = Math.round(((i + 1) / totalSections) * 90);
        await prisma.docGeneration.update({
          where: { orgId_title: { orgId, title } },
          data: { progress },
        });

        // Rate limit between sections
        await delay(DELAY_BETWEEN_SECTIONS_MS);
      }

      // Assemble full page
      const now = new Date().toISOString().split("T")[0];
      const banner = `<p><strong>Auto-generated by AntAtlas on ${now}.</strong> This page is a draft — review and publish when ready.</p>`;
      const fullBody = `${banner}\n\n${sections.join("\n\n")}`;

      if (dryRun) {
        logger.info({ title, bodyLength: fullBody.length }, "Dry run — not creating Confluence page");
        await prisma.docGeneration.update({
          where: { orgId_title: { orgId, title } },
          data: { status: "created", progress: 100, generatedAt: new Date() },
        });
      } else {
        // Create page in Confluence as draft. ATL-016 — schema allows null
        // for parentPageId; coerce to undefined so createPage's `string | undefined`
        // option type is satisfied.
        const page = await createPage(cloudId, space.confluenceSpaceId, title, fullBody, confluenceToken, {
          parentId: parentPageId ?? undefined,
          status: "draft",
        });

        // Persist ConfluencePage + DocCodeRef + FreshnessScore BEFORE marking as "created"
        // so any failure here keeps the generation as "failed" rather than silently missing records
        const confluencePage = await prisma.confluencePage.upsert({
          where: { spaceId_confluencePageId: { spaceId, confluencePageId: page.id } },
          create: { spaceId, confluencePageId: page.id, title, status: "draft", lastUpdatedAt: new Date() },
          update: { title, status: "draft", lastUpdatedAt: new Date() },
        });

        const repoId = node.repoId ?? (await (async () => {
          const meta = node.metadata as Record<string, unknown> | null;
          const repoFullName = meta?.repoFullName as string | undefined;
          if (!repoFullName) return null;
          const r = await prisma.repository.findFirst({ where: { fullName: repoFullName, orgId } });
          return r?.id ?? null;
        })());

        if (repoId) {
          // Back-compat: legacy DocCodeRef row keeps the freshness route's `isAiGenerated` flag working.
          await prisma.docCodeRef.upsert({
            where: { id: `generated-${confluencePage.id}-${repoId}` },
            create: {
              id: `generated-${confluencePage.id}-${repoId}`,
              pageId: confluencePage.id,
              repoId,
              refType: "generated",
              refValue: title,
              confidence: 1.0,
            },
            update: {},
          });

          // New pipeline — route through the engine so the match record exists with a decision log.
          // The system KNOWS this is a real link (we just generated the doc for this repo).
          // `system_generated` is a strong signal type distinct from `manual_override`: the latter
          // means a human confirmed the link, the former means the doc-generator created the doc
          // FOR this repo and is the load-bearing source of the linkage. Auditors querying
          // "all manual overrides" must not see generator-created matches.
          // Doc-content review is a separate concern handled by DocGeneration.status + the
          // freshness route's isAiGenerated flag.
          const docSource = await prisma.docSource.upsert({
            where: {
              orgId_provider_externalId: { orgId, provider: "confluence", externalId: page.id },
            },
            create: {
              orgId,
              provider: "confluence",
              externalId: page.id,
              title,
              spaceId,
              lastSyncedAt: new Date(),
            },
            update: { title, lastSyncedAt: new Date() },
          });
          if (!confluencePage.docSourceId) {
            await prisma.confluencePage.update({
              where: { id: confluencePage.id },
              data: { docSourceId: docSource.id },
            });
          }
          const signals = [
            {
              type: "system_generated" as const,
              source: "doc-generator",
              value: title,
              weight: 1.0,
              repoId,
              evidenceText: `AI-generated doc for ${title}`,
              evidenceLocation: "generateDocs job",
            },
          ];
          const decision = decide(signals);
          await persistMatchDecision(prisma, {
            orgId,
            docSourceId: docSource.id,
            signals,
            decision,
            reason: "doc-generator created this page",
          });
        }

        // FreshnessScore with score "fresh" makes the doc appear immediately in Doc Freshness
        // The isAiGenerated flag (via refType="generated" on DocCodeRef) forces it into needs_review
        await prisma.freshnessScore.create({
          data: { orgId, pageId: confluencePage.id, score: "fresh", staleDays: 0, docLastUpdatedAt: new Date() },
        });

        await prisma.docGeneration.update({
          where: { orgId_title: { orgId, title } },
          data: { status: "created", progress: 100, confluencePageId: page.id, generatedAt: new Date() },
        });

        logger.info({ title, pageId: page.id }, "Confluence page created");
      }

      created++;

      // Delay between services to respect Confluence rate limits
      await delay(DELAY_BETWEEN_PAGES_MS);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      logger.error({ title, err: errorMessage }, "Failed to generate doc for service");

      await prisma.docGeneration.update({
        where: { orgId_title: { orgId, title } },
        data: { status: "failed", error: errorMessage },
      });

      failed++;
    }
  }

  logger.info({ orgId, created, skipped, failed }, "Doc generation complete");
}

async function gatherSourceMaterial(
  node: { name: string; repoId: string | null; basePath: string | null; metadata: unknown },
  githubToken: string,
  ctx: { orgId: string; jobId: string },
): Promise<string> {
  const fetchCtx = (resource: string) => ({
    orgId: ctx.orgId,
    jobId: ctx.jobId,
    jobName: JOBS.GENERATE_DOCS,
    provider: "github" as const,
    resource,
  });
  const parts: string[] = [];
  const metadata = node.metadata as Record<string, unknown> | null;

  // Basic info
  parts.push(`### Service Info
- Name: ${node.name}
- Repository: ${metadata?.repoFullName ?? "unknown"}
- Language: ${metadata?.language ?? "unknown"}
- Base Path: ${node.basePath || "(root)"}`);

  // Get repo details — repoId may be stale after re-ingestion, fall back to fullName lookup
  const repoFullName = metadata?.repoFullName as string | undefined;
  const repo = node.repoId
    ? (await prisma.repository.findUnique({ where: { id: node.repoId } }) ??
       (repoFullName ? await prisma.repository.findFirst({ where: { fullName: repoFullName } }) : null))
    : (repoFullName ? await prisma.repository.findFirst({ where: { fullName: repoFullName } }) : null);
  if (!repo) return parts.join("\n\n");

  const [owner] = repo.fullName.split("/");
  if (!owner) return parts.join("\n\n");

  // File tree (from DB — already ingested)
  const files = await prisma.file.findMany({
    where: {
      repoId: repo.id,
      ...(node.basePath ? { path: { startsWith: node.basePath } } : {}),
    },
    select: { path: true, extension: true, isDoc: true },
    take: 500,
  });

  parts.push(`### File Tree (${files.length} files)
${files.map((f) => f.path).join("\n")}`);

  // Try to read README
  const readmePaths = node.basePath
    ? [`${node.basePath}/README.md`, `${node.basePath}/readme.md`]
    : ["README.md", "readme.md"];

  for (const readmePath of readmePaths) {
    try {
      const snippet = await withEphemeralFetch(
        fetchCtx(readmePath),
        () => getFileContent(githubToken, owner, repo.name, readmePath),
        (content) => content.slice(0, 5000),
      );
      parts.push(`### README.md
${snippet}`);
      break;
    } catch {
      // Not found — continue
    }
  }

  // Try to read manifest files
  const language = (metadata?.language as string) ?? repo.language;
  const manifests = getManifestFiles(language);
  for (const manifest of manifests) {
    const manifestPath = node.basePath ? `${node.basePath}/${manifest}` : manifest;
    try {
      const snippet = await withEphemeralFetch(
        fetchCtx(manifestPath),
        () => getFileContent(githubToken, owner, repo.name, manifestPath),
        (content) => content.slice(0, 3000),
      );
      parts.push(`### ${manifest}
${snippet}`);
      break; // Only need first manifest found
    } catch {
      // Not found — continue
    }
  }

  // Try to read entry point files
  const entryPoints = getEntryPointFiles(language);
  let entryFound = false;
  for (const entry of entryPoints) {
    const entryPath = node.basePath ? `${node.basePath}/${entry}` : entry;
    // Check if file exists in our DB first (avoid unnecessary API calls)
    const exists = files.some((f) => f.path === entryPath);
    if (!exists) continue;

    try {
      const truncated = await withEphemeralFetch(
        fetchCtx(entryPath),
        () => getFileContent(githubToken, owner, repo.name, entryPath),
        (content) => content.split("\n").slice(0, 200).join("\n"),
      );
      parts.push(`### Entry Point: ${entry}
${truncated}`);
      entryFound = true;
      break;
    } catch {
      // Not found — continue
    }
  }

  // If no entry point, try to read up to 2 key source files
  if (!entryFound) {
    const keyFiles = files
      .filter((f) => f.extension && [".ts", ".js", ".go", ".py", ".rs"].includes(f.extension))
      .slice(0, 2);

    for (const kf of keyFiles) {
      try {
        const truncated = await withEphemeralFetch(
          fetchCtx(kf.path),
          () => getFileContent(githubToken, owner, repo.name, kf.path),
          (content) => content.split("\n").slice(0, 150).join("\n"),
        );
        parts.push(`### Source: ${kf.path}
${truncated}`);
      } catch {
        // Skip
      }
    }
  }

  return parts.join("\n\n");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
