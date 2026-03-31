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

    // Fastify validation errors
    const fastifyError = error as { statusCode?: number; message: string };
    if (fastifyError.statusCode === 400) {
      return reply.code(400).send({
        error: "BAD_REQUEST",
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
