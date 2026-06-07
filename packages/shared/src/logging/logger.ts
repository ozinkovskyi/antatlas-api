// ATL-014 — Shared `createLogger` factory. Every process (api, worker,
// future mcp per ADR-005) calls this so redaction, base bindings, and
// the serialised shape stay consistent across the system. If a new
// secret-bearing field shows up tomorrow, it gets added to redact.ts
// once and every logger inherits the rule.

import pino, { type Logger, type LoggerOptions } from "pino";
import { REDACT_PATHS } from "./redact.js";

export interface CreateLoggerOptions {
  // Optional base bindings — `{ name: "api" }`, `{ pid, gitSha }`,
  // etc. Merged into every emitted record. Use sparingly: every byte
  // here multiplies across millions of log lines.
  base?: Record<string, unknown>;
  // Allows tests + dev tooling to override the level without touching
  // env. Defaults to `info` in production and `debug` otherwise.
  level?: LoggerOptions["level"];
  // Pretty-print is opt-in via env var — keep prod JSON.
  pretty?: boolean;
}

export function createLogger(
  name: string,
  options: CreateLoggerOptions = {},
): Logger {
  const isProd = process.env.NODE_ENV === "production";
  const level = options.level ?? (isProd ? "info" : "debug");

  return pino({
    name,
    level,
    base: { ...options.base },
    redact: {
      paths: [...REDACT_PATHS],
      censor: "[REDACTED]",
    },
    // Stable serialisation of errors so consumers see message + stack
    // without the noisy enumerable properties some libs attach.
    serializers: pino.stdSerializers,
    // Use process.env-driven pretty transport when explicitly opted in
    // OR in dev. Never in production — pretty has nontrivial cost.
    transport:
      !isProd && (options.pretty ?? true)
        ? { target: "pino-pretty", options: { colorize: true } }
        : undefined,
  });
}
