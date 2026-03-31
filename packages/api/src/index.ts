import { buildServer } from "./server.js";
import { config } from "./config.js";

const server = await buildServer();

try {
  await server.listen({ port: config.PORT, host: "0.0.0.0" });
  server.log.info(`API server listening on port ${config.PORT}`);
} catch (err) {
  server.log.error(err);
  process.exit(1);
}
