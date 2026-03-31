import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import cors from "@fastify/cors";
import { config } from "../config.js";

const ALLOWED_ORIGINS = new Set([
  config.FRONTEND_URL,
  "http://localhost:5173",
  "http://localhost:8080",
  "http://[::1]:5173",
  "http://[::1]:8080",
]);

export const corsPlugin = fp(async function corsPlugin(fastify: FastifyInstance) {
  await fastify.register(cors, {
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.has(origin)) return cb(null, true);
      cb(new Error("Not allowed by CORS"), false);
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  });

  // Ensure CORS headers are present even on early replies (e.g. Clerk 401s)
  fastify.addHook("onSend", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && ALLOWED_ORIGINS.has(origin) && !reply.hasHeader("access-control-allow-origin")) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-credentials", "true");
    }
  });
});
