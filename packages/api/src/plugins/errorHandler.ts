import type { FastifyInstance } from "fastify";
import { AppError } from "@antatlas/shared";
import { ZodError } from "zod";
import fp from "fastify-plugin";

export const errorHandlerPlugin = fp(async function errorHandlerPlugin(fastify: FastifyInstance) {
  fastify.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      fastify.log.warn({ err: error, path: request.url }, error.message);
      return reply.code(error.statusCode).send({
        error: error.code ?? error.name,
        message: error.message,
      });
    }

    if (error instanceof ZodError) {
      fastify.log.warn({ err: error, path: request.url }, "Validation error");
      return reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: error.flatten().fieldErrors,
      });
    }

    // Framework-thrown errors with a real statusCode (Fastify validation
    // 400, @fastify/rate-limit 429, etc.). Pass the status through with a
    // structured body — without this, every 4xx the framework throws is
    // squashed into a 500 by the catch-all below. That hid `@fastify/
    // rate-limit`'s 429s as 500s, so the dashboard's TanStack hooks never
    // saw Retry-After and the user saw fake "Internal Server Error" toasts
    // during legitimate throttling. Fixed 2026-06-08.
    const fastifyError = error as { statusCode?: number; code?: string; message: string };
    if (
      typeof fastifyError.statusCode === "number" &&
      fastifyError.statusCode >= 400 &&
      fastifyError.statusCode < 500
    ) {
      return reply.code(fastifyError.statusCode).send({
        error: fastifyError.code ?? "BAD_REQUEST",
        message: fastifyError.message,
      });
    }

    fastify.log.error({ err: error, path: request.url }, "Unhandled error");
    return reply.code(500).send({
      error: "INTERNAL_SERVER_ERROR",
      message: "An unexpected error occurred",
    });
  });
});
