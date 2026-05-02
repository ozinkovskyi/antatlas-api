import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { JOBS, type ExtractDependenciesPayload } from "@antatlas/shared";
import { getParserForExtension } from "../parsers/treeSitter.js";
import { getInstallationToken, getFileContent } from "../integrations/github.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";

const prisma = new PrismaClient();
const logger = pino({ name: "extractDependencies" });

const PARSEABLE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go"];

function resolveRelativeImport(sourcePath: string, importPath: string): string {
  if (!importPath.startsWith(".")) return importPath;

  const sourceDir = sourcePath.substring(0, sourcePath.lastIndexOf("/") + 1);
  const parts = (sourceDir + importPath).split("/");
  const resolved: string[] = [];

  for (const part of parts) {
    if (part === "..") {
      resolved.pop();
    } else if (part !== ".") {
      resolved.push(part);
    }
  }

  return resolved.join("/");
}

export async function processExtractDependencies(job: Job<ExtractDependenciesPayload>) {
  const { orgId } = job.data;
  logger.info({ orgId }, "Starting dependency extraction");

  const repos = await prisma.repository.findMany({
    where: { orgId },
    include: {
      org: { include: { githubConnection: true } },
    },
  });

  for (const repo of repos) {
    const connection = repo.org.githubConnection;
    if (!connection) continue;

    const token = await getInstallationToken(Number(connection.installationId));
    const [owner] = repo.fullName.split("/");

    const files = await prisma.file.findMany({
      where: {
        repoId: repo.id,
        extension: { in: PARSEABLE_EXTENSIONS },
      },
      select: { id: true, path: true, extension: true },
    });

    logger.info({ repoId: repo.id, fileCount: files.length }, "Extracting dependencies");

    // Build path → file ID index for this repo
    const pathToId = new Map<string, string>();
    for (const f of files) {
      pathToId.set(f.path, f.id);
    }

    for (const file of files) {
      const parser = await getParserForExtension(file.extension ?? "");
      if (!parser) continue;

      let imports: ReturnType<typeof parser>;
      try {
        imports = await withEphemeralFetch(
          {
            orgId,
            jobId: String(job.id ?? ""),
            jobName: JOBS.EXTRACT_DEPENDENCIES,
            provider: "github",
            resource: file.path,
          },
          () => getFileContent(token, owner!, repo.name, file.path),
          (content) => parser(content),
        );
      } catch {
        continue;
      }
      const deps: Array<{ sourceFileId: string; targetFileId: string; dependencyType: string; rawImportPath: string }> = [];

      for (const { importPath } of imports) {
        // Skip external packages
        if (!importPath.startsWith(".") && !importPath.startsWith("@/") && !importPath.startsWith("~/")) {
          continue;
        }

        const resolved = resolveRelativeImport(file.path, importPath);

        // Try with and without extensions
        const candidates = [
          resolved,
          `${resolved}.ts`,
          `${resolved}.tsx`,
          `${resolved}/index.ts`,
          `${resolved}/index.tsx`,
          `${resolved}.js`,
          `${resolved}/index.js`,
        ];

        for (const candidate of candidates) {
          const targetId = pathToId.get(candidate);
          if (targetId && targetId !== file.id) {
            deps.push({
              sourceFileId: file.id,
              targetFileId: targetId,
              dependencyType: "import",
              rawImportPath: importPath,
            });
            break;
          }
        }
      }

      // Upsert dependency records
      for (const dep of deps) {
        try {
          await prisma.dependency.upsert({
            where: {
              sourceFileId_targetFileId_dependencyType: {
                sourceFileId: dep.sourceFileId,
                targetFileId: dep.targetFileId,
                dependencyType: dep.dependencyType,
              },
            },
            create: dep,
            update: { rawImportPath: dep.rawImportPath },
          });
        } catch {
          // Ignore unique constraint violations
        }
      }
    }

    logger.info({ repoId: repo.id }, "Dependency extraction complete for repo");
  }

  // Dispatch architecture build
  const { Queue } = await import("bullmq");
  const { config } = await import("../config.js");
  const archQueue = new Queue("architecture-build", {
    connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  });
  await archQueue.add(JOBS.BUILD_ARCHITECTURE, { orgId });
  await archQueue.close();

  logger.info({ orgId }, "Dependency extraction complete");
}
