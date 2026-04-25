import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { JOBS, type LinkDocsToCodePayload } from "@antatlas/shared";
import { callClaude, LINKING_SYSTEM_PROMPT } from "../integrations/claude.client.js";
import { getValidToken, getPageContent } from "../integrations/confluence.client.js";

const LINK_CONCURRENCY = 3;

const prisma = new PrismaClient();
const logger = pino({ name: "linkDocsToCode" });

// Layer 1: Regex patterns to find explicit references in page content
const GITHUB_URL_RE = /github\.com\/[\w-]+\/([\w.-]+)(?:\/(?:blob|tree|raw)\/[\w-]+\/([\w./%-]+))?/g;
const FILE_PATH_RE = /\b((?:src|lib|pkg|app|packages?|services?|cmd|internal)\/[\w./%-]+\.\w{2,6})\b/g;
const API_ENDPOINT_RE = /\b(?:GET|POST|PUT|DELETE|PATCH)\s+(\/[\w./:-{}]+)/g;

interface LLMLink {
  repoName: string;
  filePaths: string[];
  confidence: number;
}

export async function process(job: Job<LinkDocsToCodePayload>) {
  try {
    return await runLink(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.confluenceConnection.update({
      where: { orgId: job.data.orgId },
      data: { syncStage: "done", syncFinishedAt: new Date(), syncError: message },
    }).catch(() => {});
    throw err;
  }
}

async function runLink(job: Job<LinkDocsToCodePayload>) {
  const { orgId, pageIds } = job.data;
  logger.info({ orgId }, "Starting doc-code linking");

  const repos = await prisma.repository.findMany({
    where: { orgId },
    include: { files: { select: { id: true, path: true } } },
  });

  // Build lookup maps
  const repoByName = new Map(repos.map((r) => [r.name, r]));
  const repoByFullName = new Map(repos.map((r) => [r.fullName, r]));
  const fileByPath = new Map<string, { id: string; repoId: string }>();
  for (const repo of repos) {
    for (const file of repo.files) {
      fileByPath.set(`${repo.id}:${file.path}`, { id: file.id, repoId: repo.id });
    }
  }

  const pages = await prisma.confluencePage.findMany({
    where: {
      space: { orgId },
      ...(pageIds ? { id: { in: pageIds } } : {}),
    },
    select: {
      id: true,
      confluencePageId: true,
      title: true,
      content: true,
      space: { select: { key: true } },
    },
  });

  logger.info({ pageCount: pages.length }, "Processing pages for linking");

  // Wipe stale refs for these pages so re-linking reflects the current repo set
  // (e.g. when a new repo was just connected). Idempotent across runs.
  if (pages.length > 0) {
    await prisma.docCodeRef.deleteMany({
      where: { pageId: { in: pages.map((p) => p.id) } },
    });
  }

  // Only open a Confluence connection if some pages lack stored content
  const missingContent = pages.filter((p) => !p.content);
  let confluenceToken: string | null = null;
  let cloudId: string | null = null;
  if (missingContent.length > 0) {
    const conn = await getValidToken(orgId);
    confluenceToken = conn.token;
    cloudId = conn.cloudId;
    logger.info({ count: missingContent.length }, "Fetching content for pages not yet cached");
  }

  async function processPage(page: (typeof pages)[0]): Promise<void> {
    // Read from DB cache; fall back to Confluence API only if missing
    let content = page.content ?? "";
    if (!content && confluenceToken && cloudId) {
      try {
        content = await getPageContent(cloudId, page.confluencePageId, confluenceToken);
        // Persist so future runs don't re-fetch
        await prisma.confluencePage.update({
          where: { id: page.id },
          data: { content },
        });
      } catch {
        content = page.title;
      }
    }
    if (!content) content = page.title;

    const refs: Array<{
      fileId: string | null;
      repoId: string | null;
      refType: string;
      refValue: string;
      confidence: number;
    }> = [];

    // --- LAYER 1: Regex extraction ---
    let match: RegExpExecArray | null;
    const ghRegex = new RegExp(GITHUB_URL_RE.source, GITHUB_URL_RE.flags);
    while ((match = ghRegex.exec(content)) !== null) {
      const repoName = match[1];
      const filePath = match[2];
      const repo = repoByName.get(repoName ?? "");
      if (repo) {
        const fileKey = filePath ? `${repo.id}:${filePath}` : null;
        const fileRecord = fileKey ? fileByPath.get(fileKey) : null;
        refs.push({
          fileId: fileRecord?.id ?? null,
          repoId: repo.id,
          refType: "github_url",
          refValue: match[0],
          confidence: 1.0,
        });
      }
    }

    const pathRegex = new RegExp(FILE_PATH_RE.source, FILE_PATH_RE.flags);
    while ((match = pathRegex.exec(content)) !== null) {
      const filePath = match[1];
      for (const repo of repos) {
        const fileRecord = fileByPath.get(`${repo.id}:${filePath}`);
        if (fileRecord) {
          refs.push({
            fileId: fileRecord.id,
            repoId: repo.id,
            refType: "file_path",
            refValue: filePath,
            confidence: 0.9,
          });
        }
      }
    }

    // --- LAYER 2: Heuristic matching ---
    const titleWords = page.title.toLowerCase().split(/\s+/);
    for (const word of titleWords) {
      if (word.length < 3) continue;
      const repo = repoByName.get(word) ?? repoByFullName.get(word);
      if (repo && !refs.some((r) => r.repoId === repo.id)) {
        refs.push({ fileId: null, repoId: repo.id, refType: "service_name", refValue: word, confidence: 0.6 });
      }
    }

    const spaceKey = page.space.key.toLowerCase();
    for (const repo of repos) {
      if (
        repo.name.toLowerCase().includes(spaceKey) ||
        spaceKey.includes(repo.name.toLowerCase().substring(0, 4))
      ) {
        if (!refs.some((r) => r.repoId === repo.id)) {
          refs.push({ fileId: null, repoId: repo.id, refType: "service_name", refValue: spaceKey, confidence: 0.5 });
        }
      }
    }

    // --- LAYER 3: LLM pass (only if deterministic layers covered < 2 distinct repos) ---
    const distinctRepoCount = new Set(refs.map((r) => r.repoId).filter(Boolean)).size;
    if (distinctRepoCount < 2) {
      try {
        const topLevelDirs = repos.map((r) => ({
          name: r.name,
          topLevelDirs: ["src", "lib", "pkg", "cmd", "internal", "services", "handlers"],
        }));
        const userMessage = `
PAGE TITLE: ${page.title}
PAGE CONTENT (first 3000 chars):
${content.substring(0, 3000)}

REPOSITORIES AND THEIR TOP-LEVEL STRUCTURE:
${topLevelDirs.map((r) => `- ${r.name}: ${r.topLevelDirs.join(", ")}`).join("\n")}
`;
        const llmResponse = await callClaude(LINKING_SYSTEM_PROMPT, userMessage);
        const parsed = JSON.parse(llmResponse) as { links: LLMLink[] };

        for (const link of parsed.links) {
          const repo = repoByName.get(link.repoName);
          if (!repo) continue;

          if (link.filePaths.length > 0) {
            for (const fp of link.filePaths) {
              const fileRecord = fileByPath.get(`${repo.id}:${fp}`);
              refs.push({
                fileId: fileRecord?.id ?? null,
                repoId: repo.id,
                refType: "llm_inferred",
                refValue: fp,
                confidence: link.confidence,
              });
            }
          } else {
            refs.push({
              fileId: null,
              repoId: repo.id,
              refType: "llm_inferred",
              refValue: link.repoName,
              confidence: link.confidence,
            });
          }
        }
      } catch (err) {
        logger.warn({ err, pageId: page.id }, "LLM linking failed, skipping");
      }
    }

    // Upsert DocCodeRef records
    for (const ref of refs) {
      try {
        await prisma.docCodeRef.create({
          data: {
            pageId: page.id,
            fileId: ref.fileId,
            repoId: ref.repoId,
            refType: ref.refType,
            refValue: ref.refValue,
            confidence: ref.confidence,
          },
        });
      } catch {
        // Duplicate — skip
      }
    }
  }

  // Process pages in parallel batches
  for (let i = 0; i < pages.length; i += LINK_CONCURRENCY) {
    await Promise.all(pages.slice(i, i + LINK_CONCURRENCY).map(processPage));
  }

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { syncStage: "computing" },
  }).catch(() => {});

  // Dispatch freshness computation
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const freshnessQueue = new Queue("freshness-computation", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, { orgId });
  await freshnessQueue.close();

  logger.info({ orgId }, "Doc-code linking complete");
}
