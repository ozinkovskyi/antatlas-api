import type { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { config } from "../config.js";

export async function corsPlugin(fastify: FastifyInstance) {
  await fastify.register(cors, {
    origin: config.FRONTEND_URL,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  });
}
